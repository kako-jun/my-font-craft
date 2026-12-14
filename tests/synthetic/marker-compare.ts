/**
 * マーカー検出の比較（#145・検証用）: `npm run test:marker-compare`
 *
 * 現行（ブロブ方式・旧マーカー）と、同心円（走査線比 1:1:3:1:1・左上のみ 2:1:1:1:2）を、
 * #141 の生成器のケースで比べる。本番の既定は変えない（Rust 側は feature `marker-ratio` の
 * example だけ。cli/examples/marker_compare.rs）。
 *
 *   cd cli && cargo build --release --features marker-ratio --example marker_compare
 *   npm run test:marker-compare [-- --seeds 0x141,0x142] [-- --full] [-- --only A-curl] [-- --photos <実写の 01_input.png>...]
 *
 * - 旧マーカーのページ（現行方式用）と、同じページのマーカーだけを同心円に差し替えたページ
 *   （同心円方式用）を同じ劣化で作り、劣化後の真値（マーカー中心・QR の角）は幾何変換から計算する。
 * - 追加ケース R10/R20/R30 は紙を面内で 10/20/30° 回した木目背景（実写 2 枚の回転に相当。
 *   ladder には無い）。ladder・生成器のファイルは変えない。
 * - --photos は実写（読み取り専用。コピー・保存しない）を現行・輪の走査線比・QR で処理して表にする。
 * - 出力: tests/fixtures/loop-out/marker-compare/（.gitignore 対象）。終了コードは常に 0。
 */

import { createCanvas, loadImage } from 'canvas';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyHomography,
  computeDistortedCorners,
  computeHomography,
  distortPng,
  generateWoodTexture,
  type DistortOptions,
  type Point,
} from '../fixtures/distort';
import { mulberry32 } from '../fixtures/postprocess';
import {
  CENTER_MARKER_X,
  CENTER_MARKER_Y,
  CENTER_MARKER_SIZE,
  MARKER_SIZE,
  MARKERS,
  QR_SIZE,
  QR_X,
  QR_Y,
} from '../../src/lib/template/layout';
import { buildLadder } from './cases';
import { applyDegrades, DEGRADE_PARAMS, type EncodedImage } from './degrade';
import { renderClean } from './render';
import type { CaseSpec, DegradeSpec } from './spec';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const OUT = path.join(HERE, '..', 'fixtures', 'loop-out', 'marker-compare');
const BIN =
  process.env.MFC_COMPARE_BIN ??
  path.join(ROOT, 'cli', 'target', 'release', 'examples', 'marker_compare');

const PX_PER_MM = 300 / 25.4;
const px = (mm: number) => mm * PX_PER_MM;
/** 真値からこの距離（px。約 3.4mm = 外径の約 4 割）を超えたら「別のものを採用した」 */
const WRONG_PX = 40;

// ---------------------------------------------------------------------------
// 真値: 劣化後のマーカー中心・QR の角・紙の四隅
// ---------------------------------------------------------------------------

interface Geom {
  opts: DistortOptions;
  wood: boolean;
}

interface Truth {
  tl: Point;
  tr: Point;
  bl: Point;
  br: Point;
  center: Point;
  qr: Point[]; // 左上, 右上, 右下, 左下
  paper: Point[]; // 左上, 右上, 右下, 左下
}

const STD_WOOD = DEGRADE_PARAMS.wood;

/** applyDegrades（degrade.ts）と同じ幾何の選び方・乱数の消費で、幾何のパラメータを再現する */
function geomOf(degrade: DegradeSpec[], seed: number): Geom | null {
  const rand = mulberry32((seed ^ 0x5bd1e995) >>> 0);
  const sign = rand() < 0.5 ? 1 : -1;
  const find = (id: string) => degrade.find((d) => d.id === id);
  const mk = (t: number, r: number, pad: number): DistortOptions => ({
    rotateDeg: r * sign,
    trapezoid: t,
    scale: 0.95,
    padding: pad,
    background: [96, 96, 96],
  });
  const wo = find('wood');
  if (wo) {
    const p = STD_WOOD[wo.severity - 1];
    return { opts: mk(p.trapezoid, p.rotateDeg, p.padding), wood: true };
  }
  const pe = find('perspective');
  if (pe) {
    const p = DEGRADE_PARAMS.perspective[pe.severity - 1];
    return { opts: mk(p.trapezoid, p.rotateDeg, 200), wood: false };
  }
  const ts = find('tilt-shadow');
  if (ts) {
    const p = DEGRADE_PARAMS['tilt-shadow'][ts.severity - 1];
    return { opts: mk(p.trapezoid, p.rotateDeg, 200), wood: false };
  }
  return null;
}

function truthOf(degrade: DegradeSpec[], geom: Geom | null, cleanW: number, cleanH: number): Truth {
  const curl = degrade.find((d) => d.id === 'curl');
  const curlMap = (p: Point): Point => {
    if (!curl) return p;
    const a = DEGRADE_PARAMS.curl[curl.severity - 1].amplitudePx;
    const t = (p.x / (cleanW - 1)) ** 2;
    // 出力の y で sy = y - a·t·sin(πy/h) が元の y になる: 固定点反復で求める
    let y = p.y;
    for (let i = 0; i < 8; i++) y = p.y + a * t * Math.sin((Math.PI * y) / cleanH);
    return { x: p.x, y };
  };
  let geo = (p: Point): Point => p;
  if (geom) {
    const pad = geom.opts.padding ?? 200;
    const outW = cleanW + pad * 2;
    const outH = cleanH + pad * 2;
    const dst = computeDistortedCorners(cleanW, cleanH, outW, outH, geom.opts);
    const src: Point[] = [
      { x: 0, y: 0 },
      { x: cleanW - 1, y: 0 },
      { x: 0, y: cleanH - 1 },
      { x: cleanW - 1, y: cleanH - 1 },
    ];
    const h = computeHomography(src, dst);
    geo = (p) => applyHomography(h, p.x, p.y);
  }
  const f = (xMm: number, yMm: number) => geo(curlMap({ x: px(xMm), y: px(yMm) }));
  const c = MARKER_SIZE / 2;
  return {
    tl: f(MARKERS.topLeft.x + c, MARKERS.topLeft.y + c),
    tr: f(MARKERS.topRight.x + c, MARKERS.topRight.y + c),
    bl: f(MARKERS.bottomLeft.x + c, MARKERS.bottomLeft.y + c),
    br: f(MARKERS.bottomRight.x + c, MARKERS.bottomRight.y + c),
    center: f(CENTER_MARKER_X + CENTER_MARKER_SIZE / 2, CENTER_MARKER_Y + CENTER_MARKER_SIZE / 2),
    qr: [
      f(QR_X, QR_Y),
      f(QR_X + QR_SIZE, QR_Y),
      f(QR_X + QR_SIZE, QR_Y + QR_SIZE),
      f(QR_X, QR_Y + QR_SIZE),
    ],
    paper: [
      geo({ x: 0, y: 0 }),
      geo({ x: cleanW - 1, y: 0 }),
      geo({ x: cleanW - 1, y: cleanH - 1 }),
      geo({ x: 0, y: cleanH - 1 }),
    ],
  };
}

// ---------------------------------------------------------------------------
// 同心円マーカーのページ（旧マーカーを白で消して描き直す）
// ---------------------------------------------------------------------------

async function withTargets(clean: Buffer): Promise<Buffer> {
  const img = await loadImage(clean);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const disk = (cx: number, cy: number, r: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  };
  const target = (xMm: number, yMm: number, dMm: number, orient: boolean) => {
    const cx = px(xMm);
    const cy = px(yMm);
    const u = px(dMm) / 7;
    disk(cx, cy, px(4.7), '#ffffff'); // 旧マーカー（外径 8mm）と中心の四角を消す
    disk(cx, cy, 3.5 * u, '#000000');
    if (orient) {
      // 2:1:1:1:2
      disk(cx, cy, 1.5 * u, '#ffffff');
      disk(cx, cy, 0.5 * u, '#000000');
    } else {
      // 1:1:3:1:1
      disk(cx, cy, 2.5 * u, '#ffffff');
      disk(cx, cy, 1.5 * u, '#000000');
    }
  };
  const c = MARKER_SIZE / 2;
  target(MARKERS.topLeft.x + c, MARKERS.topLeft.y + c, MARKER_SIZE, true);
  target(MARKERS.topRight.x + c, MARKERS.topRight.y + c, MARKER_SIZE, false);
  target(MARKERS.bottomLeft.x + c, MARKERS.bottomLeft.y + c, MARKER_SIZE, false);
  target(MARKERS.bottomRight.x + c, MARKERS.bottomRight.y + c, MARKER_SIZE, false);
  target(
    CENTER_MARKER_X + CENTER_MARKER_SIZE / 2,
    CENTER_MARKER_Y + CENTER_MARKER_SIZE / 2,
    CENTER_MARKER_SIZE,
    false,
  );
  return canvas.toBuffer('image/png');
}

// ---------------------------------------------------------------------------
// ケース
// ---------------------------------------------------------------------------

interface CmpCase {
  id: string;
  spec: CaseSpec;
  /** ladder に無い追加ケース: 紙を面内で回す（度）。木目背景・縮小 */
  rotateDeg?: number;
}

function buildCases(seeds: number[], full: boolean, only?: string): CmpCase[] {
  const out: CmpCase[] = [];
  for (const st of buildLadder().slice(0, 2)) {
    for (const c of st.cases) {
      if (!full && c.id.endsWith('-s2')) continue;
      for (const seed of seeds) {
        out.push({ id: c.id, spec: { ...c, seed, blankChars: [] } });
      }
    }
  }
  // 追加（末尾）: 面内の回転
  for (const deg of [10, 20, 30]) {
    for (const seed of seeds) {
      out.push({
        id: `R${deg}`,
        rotateDeg: deg,
        spec: {
          id: `R${deg}`,
          seed,
          pageIdx: 0,
          source: 'print',
          ink: 'black-pen',
          degrade: [],
          blankChars: [],
        },
      });
    }
  }
  return only ? out.filter((c) => c.id.includes(only)) : out;
}

async function degradeFor(
  c: CmpCase,
  clean: Buffer,
): Promise<{ image: EncodedImage; geom: Geom | null }> {
  if (c.rotateDeg === undefined) {
    return {
      image: await applyDegrades(clean, c.spec.degrade, c.spec.seed),
      geom: geomOf(c.spec.degrade, c.spec.seed),
    };
  }
  const rand = mulberry32((c.spec.seed ^ 0x5bd1e995) >>> 0);
  const sign = rand() < 0.5 ? 1 : -1;
  const opts: DistortOptions = {
    rotateDeg: c.rotateDeg * sign,
    trapezoid: 0.03,
    scale: 0.72,
    padding: 450,
    background: [96, 96, 96],
  };
  const bytes = await distortPng(clean, {
    ...opts,
    backgroundTexture: (ow, oh) => generateWoodTexture(ow, oh, 0x0132 + (c.spec.seed & 0xff)),
  });
  return { image: { bytes, ext: 'png' }, geom: { opts, wood: true } };
}

// ---------------------------------------------------------------------------
// Rust 側の実行と評価
// ---------------------------------------------------------------------------

interface RustOut {
  file: string;
  ok: boolean;
  err?: string;
  ms: number;
  w: number;
  h: number;
  tl?: number[];
  tr?: number[];
  bl?: number[];
  br?: number[];
  center?: number[] | null;
  rotation?: number;
  tl_index?: number;
  rings?: { x: number; y: number; size: number }[];
  grids?: { bounds: number[][]; decoded: boolean }[];
}

function runRust(mode: string, files: string[]): Map<string, RustOut> {
  const m = new Map<string, RustOut>();
  if (files.length === 0) return m;
  // 引数が長くなりすぎないよう分割
  for (let i = 0; i < files.length; i += 20) {
    const chunk = files.slice(i, i + 20);
    const out = execFileSync(BIN, [mode, ...chunk], { encoding: 'utf8', maxBuffer: 1 << 28 });
    for (const line of out.split('\n')) {
      if (!line.startsWith('{')) continue;
      const j = JSON.parse(line) as RustOut;
      m.set(j.file, j);
    }
  }
  return m;
}

const dist = (a: Point, b: number[]) => Math.hypot(a.x - b[0], a.y - b[1]);
const mm = (p: number) => p / PX_PER_MM;

function inQuad(p: number[], q: Point[]): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const cr = (b.x - a.x) * (p[1] - a.y) - (b.y - a.y) * (p[0] - a.x);
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

type Verdict = 'ok' | 'reject' | 'wrong';

interface MethodResult {
  verdict: Verdict;
  detail: string;
  errsPx: number[]; // 4 隅の誤差
  centerFound: boolean;
  centerErrPx: number | null;
  orientOk: boolean | null;
  outsidePaper: number; // 紙の外に採用した点の数
  ms: number;
}

function evalQuad(r: RustOut, t: Truth, orientKind: 'current' | 'target'): MethodResult {
  if (!r.ok) {
    return {
      verdict: 'reject',
      detail: `棄却: ${(r.err ?? '').replace(/（.*$/, '').slice(0, 40)}`,
      errsPx: [],
      centerFound: false,
      centerErrPx: null,
      orientOk: null,
      outsidePaper: 0,
      ms: r.ms,
    };
  }
  const found = [r.tl!, r.tr!, r.bl!, r.br!];
  const truth = [t.tl, t.tr, t.bl, t.br];
  const errs = found.map((f, i) => dist(truth[i], f));
  const wrong = errs.filter((e) => e > WRONG_PX).length;
  const outside = found.filter((f) => !inQuad(f, t.paper)).length;
  const centerFound = !!r.center;
  const centerErr = r.center ? dist(t.center, r.center) : null;
  const orientOk =
    orientKind === 'current' ? r.rotation === 0 && r.tl_index === 0 : errs[0] <= WRONG_PX;
  const bad = wrong > 0 || (centerErr !== null && centerErr > WRONG_PX);
  return {
    verdict: bad ? 'wrong' : 'ok',
    detail: bad
      ? `誤採用 ${wrong}点${outside ? `（紙の外 ${outside}）` : ''}`
      : `最大 ${mm(Math.max(...errs)).toFixed(2)}mm`,
    errsPx: errs,
    centerFound,
    centerErrPx: centerErr,
    orientOk,
    outsidePaper: outside,
    ms: r.ms,
  };
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

function pctl(v: number[], q: number): number {
  if (v.length === 0) return NaN;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

interface Row {
  id: string;
  seed: number;
  cur: MethodResult;
  tgt: MethodResult;
  ring: { hit: number; extra: number; ms: number };
  qr: { read: boolean; decoded: boolean; maxErrPx: number | null; ms: number };
}

async function main() {
  const argv = process.argv.slice(2);
  const val = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (!fs.existsSync(BIN)) {
    console.error(`比較用の実行ファイルがありません: ${BIN}`);
    console.error(
      '  cd cli && cargo build --release --features marker-ratio --example marker_compare',
    );
    return;
  }
  const photosIdx = argv.indexOf('--photos');
  if (photosIdx >= 0) {
    await photos(argv.slice(photosIdx + 1).filter((a) => !a.startsWith('--')));
    return;
  }
  const seeds = (val('--seeds') ?? '0x141,0x142').split(',').map((s) => Number(s));
  const cases = buildCases(seeds, argv.includes('--full'), val('--only'));
  fs.mkdirSync(OUT, { recursive: true });

  interface Prep {
    c: CmpCase;
    truth: Truth;
    oldFile: string;
    tgtFile: string;
  }
  const preps: Prep[] = [];
  for (const c of cases) {
    const { clean } = await renderClean(c.spec);
    const cleanImg = await loadImage(clean);
    const tgtClean = await withTargets(clean);
    const old = await degradeFor(c, clean);
    const tgt = await degradeFor(c, tgtClean);
    const base = `${c.id}-s${c.spec.seed.toString(16)}`;
    const oldFile = path.join(OUT, `${base}-old.${old.image.ext}`);
    const tgtFile = path.join(OUT, `${base}-tgt.${tgt.image.ext}`);
    fs.writeFileSync(oldFile, old.image.bytes);
    fs.writeFileSync(tgtFile, tgt.image.bytes);
    preps.push({
      c,
      truth: truthOf(c.spec.degrade, old.geom, cleanImg.width, cleanImg.height),
      oldFile,
      tgtFile,
    });
    process.stderr.write(`render ${base}\n`);
  }
  const cur = runRust(
    'current',
    preps.map((p) => p.oldFile),
  );
  const tgt = runRust(
    'target',
    preps.map((p) => p.tgtFile),
  );
  const ring = runRust(
    'ring',
    preps.map((p) => p.oldFile),
  );
  const qr = runRust(
    'qr',
    preps.map((p) => p.oldFile),
  );

  const rows: Row[] = preps.map((p) => {
    const t = p.truth;
    const rr = ring.get(p.oldFile)!;
    const truthRings = [t.tr, t.bl, t.br];
    const found = rr.rings ?? [];
    const hit = truthRings.filter((tp) =>
      found.some((f) => dist(tp, [f.x, f.y]) <= WRONG_PX),
    ).length;
    const extra = found.filter(
      (f) => !truthRings.some((tp) => dist(tp, [f.x, f.y]) <= WRONG_PX),
    ).length;
    const qq = qr.get(p.oldFile)!;
    const g = qq.grids?.[0];
    let maxErr: number | null = null;
    if (g) maxErr = Math.max(...g.bounds.map((b, i) => dist(t.qr[i], b)));
    return {
      id: p.c.id,
      seed: p.c.spec.seed,
      cur: evalQuad(cur.get(p.oldFile)!, t, 'current'),
      tgt: evalQuad(tgt.get(p.tgtFile)!, t, 'target'),
      ring: { hit, extra, ms: rr.ms },
      qr: { read: !!g, decoded: !!g?.decoded, maxErrPx: maxErr, ms: qq.ms },
    };
  });

  const lines: string[] = [];
  lines.push(
    '| ケース | seed | 現行（ブロブ） | 同心円（走査線比） | 輪の走査線比（旧マーカー 3 個 / 余計） | QR（rqrr 全画像） |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    lines.push(
      `| ${r.id} | 0x${r.seed.toString(16)} | ${r.cur.verdict === 'ok' ? '' : '**'}${r.cur.detail}${r.cur.verdict === 'ok' ? '' : '**'} | ${r.tgt.verdict === 'ok' ? '' : '**'}${r.tgt.detail}${r.tgt.verdict === 'ok' ? '' : '**'} | ${r.ring.hit}/3・余計 ${r.ring.extra} | ${r.qr.read ? (r.qr.decoded ? '読めた' : '検出のみ') + (r.qr.maxErrPx !== null ? ` 角 最大 ${mm(r.qr.maxErrPx).toFixed(2)}mm` : '') : '検出なし'} |`,
    );
  }
  const summarize = (name: string, pick: (r: Row) => MethodResult) => {
    const rs = rows.map(pick);
    const n = rs.length;
    const ok = rs.filter((x) => x.verdict === 'ok').length;
    const rej = rs.filter((x) => x.verdict === 'reject').length;
    const wrong = rs.filter((x) => x.verdict === 'wrong').length;
    const outside = rs.reduce((a, x) => a + x.outsidePaper, 0);
    const center = rs.filter((x) => x.centerFound).length;
    const orient = rs.filter((x) => x.orientOk === true).length;
    const errs = rs.flatMap((x) => (x.verdict === 'ok' ? x.errsPx : []));
    const ms = rs.map((x) => x.ms);
    return `| ${name} | ${ok}/${n} | ${rej} | ${wrong} | ${outside} | ${center}/${n} | ${orient}/${n} | ${mm(pctl(errs, 0.5)).toFixed(2)} / ${mm(pctl(errs, 0.95)).toFixed(2)} / ${mm(Math.max(...errs)).toFixed(2)} | ${pctl(ms, 0.5).toFixed(0)} |`;
  };
  const sum: string[] = [];
  sum.push(
    '| 方式 | 成功（4隅+中心が真値の 3.4mm 以内） | 棄却 | 誤採用 | 紙の外の採用点 | 中心検出 | 向き正解 | 角の誤差 中央/p95/最大（mm、成功のみ） | 検出時間 中央（ms） |',
  );
  sum.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  sum.push(summarize('現行（ブロブ）', (r) => r.cur));
  sum.push(summarize('同心円（走査線比）', (r) => r.tgt));

  const md = `## 合成ケースの比較（${rows.length} 枚）\n\n${sum.join('\n')}\n\n### ケース別\n\n${lines.join('\n')}\n`;
  fs.writeFileSync(path.join(OUT, 'report.md'), md);
  console.log(md);
}

// ---------------------------------------------------------------------------
// 実写（読み取り専用）
// ---------------------------------------------------------------------------

async function photos(files: string[]) {
  if (files.length === 0) {
    console.error('--photos の後に実写の画像パスを渡す（読み取り専用。コピー・保存しない）');
    return;
  }
  const cur = runRust('current', files);
  const ring = runRust('ring', files);
  const qr = runRust('qr', files);
  const rows: string[] = [];
  for (const f of files) {
    const c = cur.get(f)!;
    const r = ring.get(f)!;
    const q = qr.get(f)!;
    const rings = (r.rings ?? [])
      .map((x) => `(${x.x.toFixed(0)},${x.y.toFixed(0)}, 外径 ${x.size.toFixed(0)})`)
      .join(' ');
    // 輪 3 点（右上・左下・右下）から QR の期待位置をアフィンで予測して、rqrr の角と比べる
    let qrNote = q.grids?.length ? (q.grids[0].decoded ? '読めた' : '検出のみ') : '検出なし';
    if ((r.rings ?? []).length === 3 && q.grids?.length) {
      const pts = [...(r.rings ?? [])];
      // 位置から割り当て: x 最大・y 最小 = 右上、x 最小 = 左下、残り = 右下（実写 4 枚は紙が回っても成り立つ）
      const tr = pts.reduce((a, b) => (b.y - b.x < a.y - a.x ? b : a));
      const rest = pts.filter((p) => p !== tr);
      const bl = rest.reduce((a, b) => (b.x < a.x ? b : a));
      const br = rest.find((p) => p !== bl)!;
      const mmPt = (x: number, y: number) => ({ x, y });
      const srcMm = [
        mmPt(MARKERS.topRight.x + 4, MARKERS.topRight.y + 4),
        mmPt(MARKERS.bottomLeft.x + 4, MARKERS.bottomLeft.y + 4),
        mmPt(MARKERS.bottomRight.x + 4, MARKERS.bottomRight.y + 4),
      ];
      const dstPx = [tr, bl, br].map((p) => ({ x: p.x, y: p.y }));
      // アフィン: 3 点で解く
      const [a, b, c2] = srcMm;
      const det = (b.x - a.x) * (c2.y - a.y) - (c2.x - a.x) * (b.y - a.y);
      const solve = (v0: number, v1: number, v2: number) => ({
        ax: ((v1 - v0) * (c2.y - a.y) - (v2 - v0) * (b.y - a.y)) / det,
        ay: ((v2 - v0) * (b.x - a.x) - (v1 - v0) * (c2.x - a.x)) / det,
      });
      const sx = solve(dstPx[0].x, dstPx[1].x, dstPx[2].x);
      const sy = solve(dstPx[0].y, dstPx[1].y, dstPx[2].y);
      const map = (X: number, Y: number): Point => ({
        x: dstPx[0].x + sx.ax * (X - a.x) + sx.ay * (Y - a.y),
        y: dstPx[0].y + sy.ax * (X - a.x) + sy.ay * (Y - a.y),
      });
      const qc = [
        map(QR_X, QR_Y),
        map(QR_X + QR_SIZE, QR_Y),
        map(QR_X + QR_SIZE, QR_Y + QR_SIZE),
        map(QR_X, QR_Y + QR_SIZE),
      ];
      const errs = q.grids![0].bounds.map((bb, i) => dist(qc[i], bb));
      const scale =
        Math.hypot(tr.x - bl.x, tr.y - bl.y) /
        Math.hypot(
          MARKERS.topRight.x - MARKERS.bottomLeft.x,
          MARKERS.topRight.y - MARKERS.bottomLeft.y,
        );
      qrNote += ` / 輪3点のアフィン予測との差 最大 ${(Math.max(...errs) / scale).toFixed(2)}mm`;
    }
    if (c.ok && q.grids?.length) {
      // 現行が採用した 4 隅の透視変換（ホモグラフィ）での QR の予測位置との差
      const mk = (m: { x: number; y: number }) => ({
        x: m.x + MARKER_SIZE / 2,
        y: m.y + MARKER_SIZE / 2,
      });
      const srcMm = [
        MARKERS.topLeft,
        MARKERS.topRight,
        MARKERS.bottomLeft,
        MARKERS.bottomRight,
      ].map(mk);
      const dst = [c.tl!, c.tr!, c.bl!, c.br!].map((v) => ({ x: v[0], y: v[1] }));
      const h = computeHomography(srcMm, dst);
      const qc = [
        applyHomography(h, QR_X, QR_Y),
        applyHomography(h, QR_X + QR_SIZE, QR_Y),
        applyHomography(h, QR_X + QR_SIZE, QR_Y + QR_SIZE),
        applyHomography(h, QR_X, QR_Y + QR_SIZE),
      ];
      const errs = q.grids[0].bounds.map((bb, i) => dist(qc[i], bb));
      const scale =
        Math.hypot(dst[1].x - dst[0].x, dst[1].y - dst[0].y) /
        (MARKERS.topRight.x - MARKERS.topLeft.x);
      qrNote += ` / 4隅のホモグラフィ予測との差 最大 ${(Math.max(...errs) / scale).toFixed(2)}mm`;
    }
    rows.push(
      `| ${path.basename(path.dirname(f))} | ${c.ok ? '採用' : `棄却（${(c.err ?? '').slice(0, 22)}）`} | ${c.ms.toFixed(0)} | ${(r.rings ?? []).length}（${rings}） | ${r.ms.toFixed(0)} | ${qrNote} |`,
    );
  }
  console.log(
    '| 写真 | 現行（ブロブ） | ms | 輪の走査線比（件数・位置） | ms | QR |\n| --- | --- | --- | --- | --- | --- |',
  );
  console.log(rows.join('\n'));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 0;
});
