/**
 * 自己改善ループの1回の実行（#149）: `npm run loop`
 *
 * 合成ページ（#141 の生成器・段階 A→D）→ アプリと同じ経路で TTF 生成 → 機械指標 → 画像 → 表。
 *
 *   npm run loop [-- --only <ケース名の部分一致>] [-- --seeds 0x141,0x142] [-- --holdout] [-- --full] [-- --ablate tps,wb]
 *
 * - 既定は「直す側が見るシード」（seeds.ts の DEV_SEEDS）。`--holdout` は取り置きシードで実行する
 *   （合否を決めるときだけ使う。直す側は取り置きの画像を見て直さない）。
 * - `--full` は劣化の強さ 2（実写の範囲を超える強さ）も含める。
 * - 出力: tests/fixtures/loop-out/<dev|holdout>/（.gitignore 対象。画像・TTF はコミットしない）
 *   <ケース>.png（文章・全字一覧の画像）、<ケース>.ttf、report.md、report.json
 * - `--ablate <段名,段名>` は処理段を無効にして測る（アブレーション #144。feature ablate の WASM が要る。出力は loop-out/<dev|holdout>-ablate-<段名>/）。
 * 終了コードは常に 0（落ちる段を出すのが目的。合否は表で読む）。
 */

import { createCanvas } from 'canvas';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import opentype from 'opentype.js';
import { HIRAGANA } from '../../src/data/characters';
import { cropEmBounds } from '../../src/lib/wasm/loader';
import { COLS, ROWS, getCellPosition, gridToCharIndex } from '../../src/lib/template/layout';
import {
  computeCoverage,
  renderSpecimen,
  type CanvasLike,
  type SpecimenFont,
} from '../../src/lib/render/specimen';
import { buildLadder } from './cases';
import { measureCase, setDisabledStages, verdict, type PageMetrics } from './measure';
import { runAppRoute } from './pipeline';
import { cellCrop, pageChars, renderCase, type RenderedCase } from './render';
import { DEV_SEEDS, holdoutSeeds } from './seeds';
import type { CaseSpec } from './spec';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = path.join(HERE, '..', 'fixtures', 'loop-out');
const REFERENCE_FONT = path.join(HERE, '..', 'fixtures', 'fonts', 'NotoSansJP-MockScan.otf');

/** ベースにしたフォントの全ページ数（ひらがな83字 = 2 ページ） */
const PAGES = [0, 1];

export interface LoopRow {
  stage: string;
  caseId: string;
  seed: number;
  pagesAccepted: number;
  pageVerdicts: string[];
  covered: number;
  target: number;
  missing: string[];
  iouMean: number | null;
  iouMin: number | null;
  recallMean: number;
  recallMin: number;
  emptyFalsePx: number;
  frameFragmentPx: number;
  strayPx: number;
  pass: boolean;
  image: string;
  messages: string[];
}

function parseArgs(argv: string[]) {
  const get = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    only: get('--only'),
    seeds: get('--seeds')
      ?.split(',')
      .map((s) => Number(s.trim())),
    holdout: argv.includes('--holdout'),
    full: argv.includes('--full'),
    ablate: get('--ablate'),
    tag: get('--tag'),
  };
}

/** TTF 側の字形を、セル crop の画素に塗る（em 座標 → crop 座標。cropEmBounds と同じ変換） */
function rasterizeGlyph(font: opentype.Font, ch: string, n: number): Uint8Array | null {
  const idx = font.charToGlyphIndex(ch);
  if (idx <= 0) return null;
  const cmds = font.glyphs.get(idx).path.commands;
  const b = cropEmBounds();
  const sx = n / (b.xMax - b.xMin);
  const sy = n / (b.yMax - b.yMin);
  const canvas = createCanvas(n, n);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, n, n);
  ctx.fillStyle = '#000000';
  const X = (x: number) => (x - b.xMin) * sx;
  const Y = (y: number) => (b.yMax - y) * sy;
  ctx.beginPath();
  for (const c of cmds) {
    if (c.type === 'M') ctx.moveTo(X(c.x), Y(c.y));
    else if (c.type === 'L') ctx.lineTo(X(c.x), Y(c.y));
    else if (c.type === 'C') ctx.bezierCurveTo(X(c.x1), Y(c.y1), X(c.x2), Y(c.y2), X(c.x), Y(c.y));
    else if (c.type === 'Q') ctx.quadraticCurveTo(X(c.x1), Y(c.y1), X(c.x), Y(c.y));
    else if (c.type === 'Z') ctx.closePath();
  }
  ctx.fill('nonzero');
  const d = ctx.getImageData(0, 0, n, n).data;
  const out = new Uint8Array(n * n);
  for (let i = 0; i < n * n; i++) out[i] = d[i * 4] < 128 ? 1 : 0;
  return out;
}

/** 文字インデックス → (row, col) */
function charIndexToCell(charIdx: number): { row: number; col: number } | null {
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      if (gridToCharIndex(row, col) === charIdx) return { row, col };
    }
  }
  return null;
}

/** 生成 TTF の各字と、正解マスク（劣化前の字の画素）の重なり（IoU） */
function computeIou(
  font: opentype.Font,
  pages: RenderedCase[],
): { mean: number; min: number } | null {
  const ious: number[] = [];
  for (const rc of pages) {
    rc.chars.forEach((ch, charIdx) => {
      const cell = charIndexToCell(charIdx);
      if (!cell) return;
      const pos = getCellPosition(cell.row, cell.col, 0);
      const crop = cellCrop(pos.x, pos.y);
      const n = crop.size;
      const truth = new Uint8Array(n * n);
      let tc = 0;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const v = rc.truth.data[(crop.y + y) * rc.truth.w + (crop.x + x)];
          truth[y * n + x] = v;
          tc += v;
        }
      }
      if (tc === 0) return;
      const g = rasterizeGlyph(font, ch, n);
      if (!g) {
        ious.push(0); // 欠けた字は重なり 0
        return;
      }
      let inter = 0;
      let uni = 0;
      for (let i = 0; i < n * n; i++) {
        if (truth[i] && g[i]) inter++;
        if (truth[i] || g[i]) uni++;
      }
      ious.push(uni ? inter / uni : 0);
    });
  }
  if (ious.length === 0) return null;
  return { mean: ious.reduce((a, b) => a + b, 0) / ious.length, min: Math.min(...ious) };
}

export interface LoopCase {
  stage: string;
  spec: CaseSpec;
}

/** ladder のケースを、シードごと・全ページ分の「フォント1本ぶん」のケースに展開する */
export function loopCases(opts: { seeds: number[]; full: boolean; only?: string }): LoopCase[] {
  const out: LoopCase[] = [];
  for (const st of buildLadder()) {
    for (const c of st.cases) {
      if (c.id === 'A-none-p2') continue; // ページ違いは1フォントにまとめる
      if (!opts.full && c.id.endsWith('-s2')) continue;
      const id = c.id === 'A-none-p1' ? 'A-none' : c.id;
      if (opts.only && !id.includes(opts.only)) continue;
      for (const seed of opts.seeds) {
        // 全字カバーを測るため、字を書かないマスは作らない
        out.push({ stage: st.stage, spec: { ...c, id, seed, pageIdx: 0, blankChars: [] } });
      }
    }
  }
  return out;
}

const pct = (v: number) => (v * 100).toFixed(1) + '%';

export async function runLoopCase(
  lc: LoopCase,
  outDir: string,
  reference: SpecimenFont | null,
): Promise<LoopRow> {
  const caseName = `${lc.spec.id}-s${lc.spec.seed.toString(16)}`;
  const pages: RenderedCase[] = [];
  for (const pageIdx of PAGES) pages.push(await renderCase({ ...lc.spec, pageIdx }));
  const metrics: PageMetrics[] = [];
  for (const rc of pages) metrics.push(await measureCase(rc));

  const app = await runAppRoute(pages, caseName);
  const font = opentype.parse(app.ttf);
  const target = [...new Set(HIRAGANA)];
  const cov = computeCoverage(font, target);
  const iou = computeIou(font, pages);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${caseName}.ttf`), Buffer.from(app.ttf));
  const useRef = lc.spec.source === 'print' && reference;
  const canvas = renderSpecimen(font, {
    createCanvas: (w, h) =>
      createCanvas(w, h) as unknown as CanvasLike & { toBuffer(t: 'image/png'): Buffer },
    gridChars: target,
    reference: useRef ? reference : undefined,
    title: `${caseName}  カバー ${cov.covered.length}/${target.length}${cov.missing.length ? '  欠け: ' + cov.missing.join('') : ''}`,
  });
  const imagePath = path.join(outDir, `${caseName}.png`);
  fs.writeFileSync(
    imagePath,
    (canvas as unknown as { toBuffer(t: 'image/png'): Buffer }).toBuffer('image/png'),
  );

  const verdicts = metrics.map((m) => verdict(m));
  const written = metrics.reduce((a, m) => a + m.writtenCells, 0);
  const accepted = metrics.filter((m) => m.accepted);
  const row: LoopRow = {
    stage: lc.stage,
    caseId: lc.spec.id,
    seed: lc.spec.seed,
    pagesAccepted: accepted.length,
    pageVerdicts: verdicts.map(
      (v, i) => `p${i + 1}:${v.pass ? 'PASS' : 'FAIL(' + v.reasons.join('/') + ')'}`,
    ),
    covered: cov.covered.length,
    target: target.length,
    missing: cov.missing,
    iouMean: iou?.mean ?? null,
    iouMin: iou?.min ?? null,
    recallMean: written
      ? metrics.reduce((a, m) => a + m.recallMean * m.writtenCells, 0) / written
      : 0,
    recallMin: accepted.length ? Math.min(...accepted.map((m) => m.recallMin)) : 0,
    emptyFalsePx: metrics.reduce((a, m) => a + m.emptyFalsePx, 0),
    frameFragmentPx: metrics.reduce((a, m) => a + m.frameFragmentPx, 0),
    strayPx: metrics.reduce((a, m) => a + m.strayPx, 0),
    pass: verdicts.every((v) => v.pass) && cov.missing.length === 0,
    image: imagePath,
    messages: app.messages.map((m) => `${m.type}: ${m.text}`),
  };
  return row;
}

export function renderReport(rows: LoopRow[], label: string): string {
  const lines: string[] = [];
  lines.push(`## ループ結果（${label}）\n`);
  lines.push(
    '| 段 | ケース | シード | 判定 | ページ受理 | 全字カバー | 欠けた字 | IoU 平均/最小 | 再現率 平均/最小 | 空マス誤検出px | 枠の切れ端px | 理由 |',
  );
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const missing =
      r.missing.length > 12
        ? r.missing.slice(0, 12).join('') + `…(+${r.missing.length - 12})`
        : r.missing.join('');
    const reasons = [
      ...r.pageVerdicts.filter((v) => v.includes('FAIL')),
      ...(r.missing.length ? ['欠け字あり'] : []),
    ].join('、');
    lines.push(
      `| ${r.stage} | ${r.caseId} | 0x${r.seed.toString(16)} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.pagesAccepted}/${PAGES.length} | ${r.covered}/${r.target} | ${missing || '-'} | ${r.iouMean === null ? '-' : `${r.iouMean.toFixed(3)} / ${r.iouMin!.toFixed(3)}`} | ${pct(r.recallMean)} / ${pct(r.recallMin)} | ${r.emptyFalsePx} | ${r.frameFragmentPx} | ${reasons} |`,
    );
  }
  const firstFail = rows.find((r) => !r.pass);
  lines.push(
    `\n落ち始める段: ${firstFail ? `${firstFail.stage}（${firstFail.caseId}）` : 'なし（全ケース PASS）'}`,
  );
  lines.push('\n画像: ' + [...new Set(rows.map((r) => path.dirname(r.image)))].join(', '));
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const seeds = args.holdout ? holdoutSeeds() : (args.seeds ?? DEV_SEEDS);
  const baseLabel = args.holdout ? 'holdout' : 'dev';
  // 段を無効にした実行は別ディレクトリに出す（既定の dev/holdout を上書きしない）
  const tag = args.tag ?? (args.ablate ? `ablate-${args.ablate.replace(/,/g, '+')}` : undefined);
  const label = tag ? `${baseLabel}-${tag}` : baseLabel;
  const outDir = path.join(OUT_ROOT, label);
  await setDisabledStages(args.ablate ?? '');
  const reference = opentype.parse(
    fs.readFileSync(REFERENCE_FONT).buffer.slice(0) as ArrayBuffer,
  ) as SpecimenFont;
  const cases = loopCases({ seeds, full: args.full, only: args.only });
  if (cases.length === 0) {
    console.log('該当するケースがありません');
    return;
  }
  const rows: LoopRow[] = [];
  for (const lc of cases) {
    const t0 = Date.now();
    const row = await runLoopCase(lc, outDir, reference);
    rows.push(row);
    console.error(
      `[loop] ${row.caseId} s0x${row.seed.toString(16)} ${row.pass ? 'PASS' : 'FAIL'} (${Date.now() - t0}ms)`,
    );
  }
  const report = renderReport(
    rows,
    `${label}・シード ${seeds.map((s) => '0x' + s.toString(16)).join(',')}`,
  );
  fs.writeFileSync(path.join(outDir, 'report.md'), report + '\n');
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(rows, null, 2) + '\n');
  console.log(report);
}

if (process.argv[1]?.endsWith('loop.ts')) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
