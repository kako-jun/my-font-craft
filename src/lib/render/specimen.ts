/**
 * 試し刷り（文章・全字一覧の画像）の描画。ブラウザと Node の両方で動く。
 *
 * - Web UI の「試し刷り」（#150）と、自己改善ループ（#149・tests/synthetic/loop.ts）が
 *   **同じ実装を共有する**。ループで AI が見る品質と、ユーザーが画面で見る品質を同じにするため。
 * - フォントは生成した TTF を opentype.js で読み、アウトラインをそのまま Canvas に塗る。
 *   OS のフォント登録（FontFace / registerFont）に依存しないので、環境差が出ない。
 * - Canvas は呼び出し側が `createCanvas` で渡す（ブラウザ: document.createElement('canvas')、
 *   Node: node-canvas の createCanvas。Node では tests/helpers/canvas-polyfill.ts を参照）。
 * - フォントに入っていない字は、字の代わりに赤枠を描く（黙って欠けさせない）。
 */

import type opentype from 'opentype.js';

export type SpecimenFont = opentype.Font;

/** 描画先キャンバスの最小形。toBuffer / toBlob などの出力は呼び出し側が行う */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(id: '2d'): CanvasRenderingContext2D | null;
}

export type CanvasFactory<T extends CanvasLike = CanvasLike> = (width: number, height: number) => T;

/** 試し刷りで組む文章。いろは歌は かな47字を1回ずつ含む */
export const SPECIMEN_TEXTS: { label: string; text: string }[] = [
  {
    label: 'いろは歌',
    text: 'いろはにほへと ちりぬるを わかよたれそ つねならむ うゐのおくやま けふこえて あさきゆめみし ゑひもせす',
  },
  {
    label: 'カタカナ',
    text: 'イロハニホヘト チリヌルヲ ワカヨタレソ ツネナラム ウヰノオクヤマ ケフコエテ アサキユメミシ ヱヒモセスン',
  },
  {
    label: '英字 pangram',
    text: 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.',
  },
  { label: '数字', text: '0123456789 3.14159 2026/12/14' },
  { label: '句読点・記号', text: '、。・「」（）！？ー〜' },
];

/** 字が（空でない）グリフとしてフォントに入っているか */
export function hasGlyph(font: SpecimenFont, ch: string): boolean {
  if (ch === ' ' || ch === '　') return true; // 空白は字送りだけ
  return font.charToGlyphIndex(ch) > 0;
}

export interface Coverage {
  covered: string[];
  /** 欠けた字（重複なし・入力順） */
  missing: string[];
}

/** 対象文字がフォントにどれだけ入っているか */
export function computeCoverage(font: SpecimenFont, chars: string[]): Coverage {
  const covered: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const ch of chars) {
    if (seen.has(ch)) continue;
    seen.add(ch);
    (hasGlyph(font, ch) ? covered : missing).push(ch);
  }
  return { covered, missing };
}

interface Placed {
  ch: string;
  x: number;
}

/** 幅 maxWidth で折り返した行ごとの字の位置 */
function layoutLines(
  font: SpecimenFont,
  text: string,
  fontSize: number,
  maxWidth: number,
): Placed[][] {
  const lines: Placed[][] = [[]];
  let x = 0;
  for (const ch of Array.from(text)) {
    const adv =
      ch === ' '
        ? fontSize * 0.5
        : hasGlyph(font, ch)
          ? font.getAdvanceWidth(ch, fontSize)
          : fontSize;
    if (x + adv > maxWidth && lines[lines.length - 1].length > 0) {
      lines.push([]);
      x = 0;
    }
    lines[lines.length - 1].push({ ch, x });
    x += adv;
  }
  return lines;
}

const MISSING_COLOR = '#d40000';

function drawMissingBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  baseline: number,
  size: number,
): void {
  ctx.save();
  ctx.strokeStyle = MISSING_COLOR;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 2, baseline - size * 0.85, size - 4, size);
  ctx.restore();
}

export interface SpecimenOptions<T extends CanvasLike> {
  createCanvas: CanvasFactory<T>;
  /** 全字一覧表に載せる字（欠けた字は赤枠）。省略すると一覧表は出さない */
  gridChars?: string[];
  /** 文章の組み方。既定は SPECIMEN_TEXTS */
  texts?: { label: string; text: string }[];
  /** 並置する元のフォント（あれば各文章の下に薄く同じ文章を組む） */
  reference?: SpecimenFont;
  /** 画像の幅（px）。既定 1000 */
  width?: number;
  /** 文章の字の大きさ（px）。既定 40 */
  fontSize?: number;
  /** 画像の上に出す見出し（ケース名など） */
  title?: string;
}

const PAD = 20;
const LABEL_H = 20;
const GRID_COLS = 12;
const GRID_CELL = 72;
const GRID_GLYPH = 52;

/**
 * 生成したフォントで組んだ文章と全字一覧表を1枚の画像にする。
 * 同じフォント・同じ設定なら同じ画像になる（乱数は使わない）。
 */
export function renderSpecimen<T extends CanvasLike>(
  font: SpecimenFont,
  opts: SpecimenOptions<T>,
): T {
  const width = opts.width ?? 1000;
  const fontSize = opts.fontSize ?? 40;
  const texts = opts.texts ?? SPECIMEN_TEXTS;
  const inner = width - PAD * 2;
  const lineH = Math.round(fontSize * 1.4);
  const refSize = Math.round(fontSize * 0.5);
  const refLineH = Math.round(refSize * 1.4);

  const blocks = texts.map((t) => ({
    ...t,
    lines: layoutLines(font, t.text, fontSize, inner),
    refLines: opts.reference ? layoutLines(opts.reference, t.text, refSize, inner) : [],
  }));

  let height = PAD;
  if (opts.title) height += LABEL_H + 4;
  for (const b of blocks) {
    height += LABEL_H + b.lines.length * lineH + b.refLines.length * refLineH + 12;
  }
  const grid = opts.gridChars ?? [];
  const gridRows = Math.ceil(grid.length / GRID_COLS);
  if (grid.length) height += LABEL_H + gridRows * GRID_CELL + 12;
  height += PAD;

  const canvas = opts.createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  const label = (text: string, y: number, color = '#555555') => {
    ctx.fillStyle = color;
    ctx.font = '14px sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(text, PAD, y);
  };

  const drawRun = (
    f: SpecimenFont,
    lines: Placed[][],
    size: number,
    lh: number,
    y0: number,
    color: string,
  ) => {
    let y = y0;
    for (const line of lines) {
      const baseline = y + Math.round(size * 1.05);
      for (const p of line) {
        if (p.ch === ' ' || p.ch === '　') continue;
        if (!hasGlyph(f, p.ch)) {
          drawMissingBox(ctx, PAD + p.x, baseline, size);
          continue;
        }
        const path = f.getPath(p.ch, PAD + p.x, baseline, size);
        path.fill = color;
        path.draw(ctx);
      }
      y += lh;
    }
    return y;
  };

  let y = PAD;
  if (opts.title) {
    label(opts.title, y + 14, '#000000');
    y += LABEL_H + 4;
  }
  for (const b of blocks) {
    label(b.label, y + 14);
    y += LABEL_H;
    y = drawRun(font, b.lines, fontSize, lineH, y, '#000000');
    if (opts.reference) y = drawRun(opts.reference, b.refLines, refSize, refLineH, y, '#6a7fa8');
    y += 12;
  }

  if (grid.length) {
    const missing = grid.filter((c) => !hasGlyph(font, c)).length;
    label(`全字一覧（${grid.length}字中 欠け ${missing}字・赤枠）`, y + 14);
    y += LABEL_H;
    grid.forEach((ch, i) => {
      const gx = PAD + (i % GRID_COLS) * GRID_CELL;
      const gy = y + Math.floor(i / GRID_COLS) * GRID_CELL;
      ctx.strokeStyle = '#dddddd';
      ctx.lineWidth = 1;
      ctx.strokeRect(gx, gy, GRID_CELL - 4, GRID_CELL - 4);
      if (hasGlyph(font, ch)) {
        const path = font.getPath(ch, gx + 6, gy + GRID_GLYPH, GRID_GLYPH);
        path.fill = '#000000';
        path.draw(ctx);
      } else {
        ctx.strokeStyle = MISSING_COLOR;
        ctx.lineWidth = 3;
        ctx.strokeRect(gx + 1, gy + 1, GRID_CELL - 6, GRID_CELL - 6);
      }
    });
  }
  return canvas;
}
