/**
 * 合成画像を v4 の処理経路（Rust の process_image を WASM でそのまま呼ぶ）に通して測る（#141）。
 *
 * 既存の単体テストは WASM をモックしており（tests/unit/processor-unused.test.ts）、実物の経路は
 * e2e（ブラウザ）でしか通っていなかった。ここでは Node から WASM を直接初期化して呼ぶ。
 * 前提: `cd cli && wasm-pack build --target web --out-dir ../src/wasm` が済んでいること（CI は済み）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCellPosition } from '../../src/lib/template/layout';
import { cellCrop, type RenderedCase, type Truth } from './render';
import { CHARS_PER_PAGE, HIRAGANA } from '../../src/data/characters';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM_JS = path.join(ROOT, 'src', 'wasm', 'mfc.js');
const WASM_BIN = path.join(ROOT, 'src', 'wasm', 'mfc_bg.wasm');

/** 位置合わせの許容（px@300dpi）。補正後の座標は公称より 1〜2px ずれうるので、字の画素を膨らませて比べる */
export const MATCH_TOLERANCE_PX = 4;
/** 枠の切れ端とみなす距離: セル crop の縁からこの距離（px）以内の、字から離れた黒画素 */
export const FRAME_FRAGMENT_EDGE_PX = 14;

interface WasmCell {
  row: number;
  col: number;
  char_index: number | null;
  is_empty: boolean;
  adopted: boolean;
  excluded_by_unused: boolean;
  cell_index: number;
  image_data: number[] | Uint8Array;
  width: number;
  height: number;
}

interface WasmResult {
  page_number: number | null;
  total_pages: number | null;
  cells: WasmCell[];
}

interface MfcModule {
  initSync: (opts: { module: Uint8Array }) => unknown;
  process_image: (bytes: Uint8Array) => unknown;
  /** feature `ablate` のビルドだけにある（#144） */
  set_disabled_stages?: (list: string) => void;
}

export function wasmAvailable(): boolean {
  return fs.existsSync(WASM_JS) && fs.existsSync(WASM_BIN);
}

let mod: MfcModule | null = null;

/** アプリと同じ WASM を Node で初期化する（以後、src/lib/wasm/loader.ts の initWasm は初期化済みとして素通りする） */
export async function initWasmForNode(): Promise<void> {
  await loadWasm();
}

/**
 * アブレーション用: カンマ区切りの段名で処理段を無効にする（#144）。
 * feature `ablate` を付けてビルドした WASM でだけ有効。本番ビルドで空でない指定をしたら止める
 *（黙って無視すると「無効にしたつもり」の測定になる）。
 */
export async function setDisabledStages(list: string): Promise<void> {
  const m = await loadWasm();
  if (m.set_disabled_stages) {
    m.set_disabled_stages(list);
  } else if (list.trim() !== '') {
    throw new Error(
      'この WASM は feature ablate なしのビルド。`wasm-pack build --target web --out-dir ../src/wasm -- --features ablate` で作り直してください',
    );
  }
}

async function loadWasm(): Promise<MfcModule> {
  if (mod) return mod;
  if (!wasmAvailable()) {
    throw new Error(
      'src/wasm が無い。`cd cli && wasm-pack build --target web --out-dir ../src/wasm` を実行してください',
    );
  }
  const m = (await import(/* @vite-ignore */ WASM_JS)) as unknown as MfcModule;
  m.initSync({ module: fs.readFileSync(WASM_BIN) });
  mod = m;
  return m;
}

export interface UnusedCheck {
  charIdx: number;
  cellIdx: number;
  expectedRatio: number;
  shouldMark: boolean;
  /** パイプラインが「使わない」と読んだか（excluded_by_unused） */
  observedMarked: boolean;
}

export interface PageMetrics {
  /** 処理が完走し、ページ番号が一致した */
  accepted: boolean;
  /** 不採用の理由（accepted = false のとき） */
  rejectReason?: string;
  /** 字を書いたマスの数（正解マスクが空でないマス） */
  writtenCells: number;
  /** インク再現率（正解の字の画素のうち、二値化後に黒として残った割合）の平均・最小 */
  recallMean: number;
  recallMin: number;
  /** 再現率 0.5 未満のマス数 */
  lowRecallCells: number;
  /** 採用されるべきマス数 / 実際に採用されたうち正しいもの / 採用されなかった / 余計に採用された */
  adoptedExpected: number;
  adoptedOk: number;
  adoptedMissing: number;
  adoptedExtra: number;
  /** 空マス（字を書いていないマス）の二値化後の黒画素の合計 = 空セル誤検出画素数 */
  emptyFalsePx: number;
  /** 字を書いたマスの中の、字から離れた黒画素の合計（ノイズ・枠の混入を含む） */
  strayPx: number;
  /** そのうち crop の縁に近いもの = 枠の切れ端の混入 */
  frameFragmentPx: number;
  unusedChecks: UnusedCheck[];
  unusedMismatches: number;
  ms: number;
}

function dilate(mask: Uint8Array, n: number, r: number): Uint8Array {
  const tmp = new Uint8Array(n * n);
  const out = new Uint8Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let v = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(n - 1, x + r) && !v; k++) v = mask[y * n + k];
      tmp[y * n + x] = v;
    }
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let v = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(n - 1, y + r) && !v; k++) v = tmp[k * n + x];
      out[y * n + x] = v;
    }
  }
  return out;
}

function truthCrop(truth: Truth, x: number, y: number, size: number): Uint8Array {
  const out = new Uint8Array(size * size);
  for (let yy = 0; yy < size; yy++) {
    for (let xx = 0; xx < size; xx++) {
      out[yy * size + xx] = truth.data[(y + yy) * truth.w + (x + xx)];
    }
  }
  return out;
}

/** 1 枚を処理経路に通して測る */
export async function measureCase(rc: RenderedCase): Promise<PageMetrics> {
  const m = await loadWasm();
  const t0 = Date.now();
  const empty = (reason: string): PageMetrics => ({
    accepted: false,
    rejectReason: reason,
    writtenCells: 0,
    recallMean: 0,
    recallMin: 0,
    lowRecallCells: 0,
    adoptedExpected: 0,
    adoptedOk: 0,
    adoptedMissing: 0,
    adoptedExtra: 0,
    emptyFalsePx: 0,
    strayPx: 0,
    frameFragmentPx: 0,
    unusedChecks: [],
    unusedMismatches: 0,
    ms: Date.now() - t0,
  });

  let result: WasmResult;
  // Rust 側の診断ログ（1 ページ数百行）を黙らせる。例外は握りつぶさず reject 理由に載せる
  const saved = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
  console.log = console.info = console.warn = console.debug = () => {};
  try {
    result = m.process_image(new Uint8Array(rc.image.bytes)) as WasmResult;
  } catch (e) {
    return empty(typeof e === 'string' ? e : String(e));
  } finally {
    Object.assign(console, saved);
  }
  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  if (result.page_number !== rc.spec.pageIdx + 1 || result.total_pages !== totalPages) {
    return empty(
      `ページ番号の不一致（期待 ${rc.spec.pageIdx + 1}/${totalPages}、実際 ${result.page_number}/${result.total_pages}）`,
    );
  }

  const blank = new Set(rc.spec.blankChars ?? []);
  const unusedBy = new Map(rc.expectedUnused.map((u) => [`${u.charIdx}:${u.cellIdx}`, u]));
  const unusedChecks: UnusedCheck[] = [];

  let written = 0;
  let recallSum = 0;
  let recallMin = 1;
  let low = 0;
  let adoptedExpected = 0;
  let adoptedOk = 0;
  let adoptedMissing = 0;
  let adoptedExtra = 0;
  let emptyFalsePx = 0;
  let strayPx = 0;
  let frameFragmentPx = 0;

  for (const c of result.cells) {
    if (c.char_index === null) continue;
    const pos = getCellPosition(c.row, c.col, c.cell_index);
    const crop = cellCrop(pos.x, pos.y);
    const n = crop.size;
    const out = new Uint8Array(n * n);
    if (c.width !== n || c.height !== n) {
      // 補正後の寸法が公称とずれている（想定外）。測れないので不採用扱いにはせず例外にする
      throw new Error(
        `セル寸法の不一致 R${c.row}C${c.col}_I${c.cell_index}: ${c.width}x${c.height} != ${n}`,
      );
    }
    const img = c.image_data;
    let outCount = 0;
    for (let i = 0; i < n * n; i++) {
      if (img[i * 4] < 128) {
        out[i] = 1;
        outCount++;
      }
    }

    const key = `${c.char_index}:${c.cell_index}`;
    const um = unusedBy.get(key);
    if (um) {
      unusedChecks.push({
        charIdx: c.char_index,
        cellIdx: c.cell_index,
        expectedRatio: um.ratio,
        shouldMark: um.shouldMark,
        observedMarked: c.excluded_by_unused,
      });
    }

    const isWritten =
      c.cell_index === 0 && !blank.has(c.char_index) && c.char_index < rc.chars.length;
    if (isWritten) {
      const truth = truthCrop(rc.truth, crop.x, crop.y, n);
      let tCount = 0;
      for (let i = 0; i < n * n; i++) tCount += truth[i];
      written++;
      const dOut = dilate(out, n, MATCH_TOLERANCE_PX);
      const dTruth = dilate(truth, n, MATCH_TOLERANCE_PX);
      let hit = 0;
      for (let i = 0; i < n * n; i++) if (truth[i] && dOut[i]) hit++;
      const recall = tCount > 0 ? hit / tCount : 1;
      recallSum += recall;
      recallMin = Math.min(recallMin, recall);
      if (recall < 0.5) low++;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const i = y * n + x;
          if (out[i] && !dTruth[i]) {
            strayPx++;
            const edge = Math.min(x, y, n - 1 - x, n - 1 - y);
            if (edge < FRAME_FRAGMENT_EDGE_PX) frameFragmentPx++;
          }
        }
      }
      const expectAdopt = !(um && um.shouldMark && c.cell_index === 0);
      if (expectAdopt) {
        adoptedExpected++;
        if (c.adopted) adoptedOk++;
        else adoptedMissing++;
      } else if (c.adopted) {
        adoptedExtra++;
      }
    } else {
      emptyFalsePx += outCount;
      if (c.adopted) adoptedExtra++;
    }
  }

  const unusedMismatches = unusedChecks.filter((u) => u.shouldMark !== u.observedMarked).length;
  return {
    accepted: true,
    writtenCells: written,
    recallMean: written ? recallSum / written : 1,
    recallMin: written ? recallMin : 1,
    lowRecallCells: low,
    adoptedExpected,
    adoptedOk,
    adoptedMissing,
    adoptedExtra,
    emptyFalsePx,
    strayPx,
    frameFragmentPx,
    unusedChecks,
    unusedMismatches,
    ms: Date.now() - t0,
  };
}

/**
 * 合否の基準（事前に決めた値。通すために緩めない）。
 * - 受理（ページ番号まで読めた）
 * - 書いた字がすべて採用され、余計なマスは採用されない
 * - 再現率の平均 ≥ 0.90、かつ再現率 0.5 未満のマスが無い
 * - 空マスの誤検出画素 ≤ 20、字から離れた黒画素のうち枠の切れ端 ≤ 100（1 ページ合計）
 * - 「使わない」欄の読みが、理想条件で算出した期待と一致
 */
export const PASS_CRITERIA = {
  recallMean: 0.9,
  lowRecallCells: 0,
  emptyFalsePx: 20,
  frameFragmentPx: 100,
};

export function verdict(m: PageMetrics): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!m.accepted) return { pass: false, reasons: [`受理されず: ${m.rejectReason}`] };
  if (m.adoptedMissing > 0) reasons.push(`未採用 ${m.adoptedMissing}`);
  if (m.adoptedExtra > 0) reasons.push(`余計な採用 ${m.adoptedExtra}`);
  if (m.recallMean < PASS_CRITERIA.recallMean)
    reasons.push(`再現率平均 ${m.recallMean.toFixed(3)}`);
  if (m.lowRecallCells > PASS_CRITERIA.lowRecallCells)
    reasons.push(`低再現マス ${m.lowRecallCells}`);
  if (m.emptyFalsePx > PASS_CRITERIA.emptyFalsePx) reasons.push(`空マス誤検出 ${m.emptyFalsePx}px`);
  if (m.frameFragmentPx > PASS_CRITERIA.frameFragmentPx)
    reasons.push(`枠の切れ端 ${m.frameFragmentPx}px`);
  if (m.unusedMismatches > 0) reasons.push(`使わない欄の不一致 ${m.unusedMismatches}`);
  return { pass: reasons.length === 0, reasons };
}
