/**
 * 合成テストデータの描画（#141）。
 *
 * v4 テンプレ（枠・QR・マーカーは generate-mock-scans.ts の generatePage が描く）の上に、
 * 軸1（字の出どころ・インク）の字と「使わない」欄の書き込みを載せ、軸2の劣化を重ねる。
 * 乱数はすべてシードから決まる（同じ CaseSpec → 同じ画像）。画像ファイルはコミットしない。
 *
 * 正解マスク: 劣化をかける前の、ページ座標（300dpi の正面）での字の画素（Uint8Array, 1 = 字）。
 * v4 の処理経路は透視補正後の正面画像を出すので、正面座標の正解と直接比べられる。
 */

import { createCanvas } from 'canvas';
import { CHARS_PER_PAGE, HIRAGANA } from '../../src/data/characters';
import {
  CELL_SIZE,
  GLYPH_BOX_SIZE,
  UNUSED_HEIGHT,
  CELL_CROP_MARGIN,
  CELL_CROP_SIZE,
} from '../../src/lib/template/layout';
import {
  FIXTURE_FONT_FAMILY,
  generatePage,
  PAGE_CANVAS,
  type PageHooks,
} from '../fixtures/generate-mock-scans';
import { mulberry32 } from '../fixtures/postprocess';
import { applyDegrades, valueNoise, type EncodedImage } from './degrade';
import { INKS, SOURCES, type CaseSpec, type UnusedMarkSpec } from './spec';

const { width: PAGE_W, height: PAGE_H, mmToPx: px } = PAGE_CANVAS;

/** 字を載せる作業キャンバスの余白（mm）。はみ出しを許すために枠より広く取る */
const GLYPH_PAD_MM = 2;

/** 「使わない」欄の判定領域の内寄せ（cli/src/layout.rs UNUSED_INNER_MARGIN_MM と同じ。測定用） */
export const UNUSED_INNER_MARGIN_MM = 0.5;
/** 濃度のしきい値・面積のしきい値（cli/src/layout.rs と同じ。測定用の複製。変更提案は docs へ） */
export const UNUSED_INK_DENSITY_MIN = 0.25;
export const UNUSED_INK_AREA_MIN = 0.03;

export interface Truth {
  w: number;
  h: number;
  /** 1 = 字の画素（ページ座標・劣化前） */
  data: Uint8Array;
}

export interface ExpectedUnused {
  charIdx: number;
  cellIdx: number;
  /** 劣化前の欄の面積比（パイプラインと同じ式。紙=白 255 として算出） */
  ratio: number;
  /** ratio が面積しきい値以上 = 「使わない」と読まれるべき */
  shouldMark: boolean;
}

export interface RenderedCase {
  spec: CaseSpec;
  /** 劣化後のエンコード済み画像（パイプラインに渡すもの） */
  image: EncodedImage;
  /** 劣化前の PNG */
  clean: Buffer;
  truth: Truth;
  /** ページ内の文字（インデックス順） */
  chars: string[];
  expectedUnused: ExpectedUnused[];
}

function mix(seed: number, a: number, b: number): number {
  let h = (seed ^ Math.imul(a + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ Math.imul(b + 0x7f4a7c15, 0x27d4eb2f)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  return (h ^ (h >>> 12)) >>> 0;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** 単チャンネル float の箱ぼかし（分離型） */
function blurAlpha(a: Float32Array, n: number, radius: number): Float32Array {
  const win = radius * 2 + 1;
  const tmp = new Float32Array(n * n);
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += a[y * n + Math.min(n - 1, Math.max(0, k))];
    for (let x = 0; x < n; x++) {
      tmp[y * n + x] = sum / win;
      sum += a[y * n + Math.min(n - 1, x + radius + 1)] - a[y * n + Math.max(0, x - radius)];
    }
  }
  for (let x = 0; x < n; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += tmp[Math.min(n - 1, Math.max(0, k)) * n + x];
    for (let y = 0; y < n; y++) {
      out[y * n + x] = sum / win;
      sum += tmp[Math.min(n - 1, y + radius + 1) * n + x] - tmp[Math.max(0, y - radius) * n + x];
    }
  }
  return out;
}

/**
 * 1 マスぶんの字の被覆率（0..1）を作る。n×n。
 * ゆらぎ（回転・せん断・位置・拡縮）→ 太さ → うねり の順。濃さのムラ（筆圧・粒状感）は別に返す。
 */
function glyphAlpha(
  char: string,
  n: number,
  styleId: CaseSpec['source'],
  inkId: CaseSpec['ink'],
  rand: () => number,
): { alpha: Float32Array; density: Float32Array } {
  const style = SOURCES[styleId];
  const ink = INKS[inkId];
  const canvas = createCanvas(n, n);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, n, n);
  const rot = ((rand() * 2 - 1) * style.rotateDeg * Math.PI) / 180;
  const skew = (rand() * 2 - 1) * style.skew;
  const dx = (rand() * 2 - 1) * px(style.offsetMm);
  const dy = (rand() * 2 - 1) * px(style.offsetMm);
  const scale = 1 + (rand() * 2 - 1) * style.scaleJitter;
  const weightVar = (rand() * 2 - 1) * style.weightJitter;

  ctx.save();
  ctx.translate(n / 2 + dx, n / 2 + dy);
  ctx.rotate(rot);
  ctx.transform(1, 0, skew, 1, 0, 0);
  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${Math.round(px(GLYPH_BOX_SIZE * style.size) * scale)}px "${FIXTURE_FONT_FAMILY}"`;
  ctx.fillText(char, 0, 0);
  ctx.restore();

  const id = ctx.getImageData(0, 0, n, n).data;
  let alpha = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) alpha[i] = 1 - id[i * 4] / 255;

  // 太さ: ぼかして、しきい値をずらして戻す（正で太く、負で細く）
  const weight = style.weight + ink.weightDelta + weightVar;
  if (Math.abs(weight) > 0.02) {
    const radius = Math.abs(weight) >= 0.3 ? 4 : 3;
    const b = blurAlpha(blurAlpha(alpha, n, radius), n, radius);
    const t = 0.5 - weight * 0.4; // weight 0.45 → 0.32（太い）、-0.4 → 0.66（細い）
    const next = new Float32Array(n * n);
    for (let i = 0; i < n * n; i++) next[i] = smoothstep(t - 0.1, t + 0.1, b[i]);
    alpha = next;
  }

  // 線のうねり（低周波の変位）
  if (style.wobbleMm > 0) {
    const amp = px(style.wobbleMm);
    const f1 = 1.5 + rand() * 1.5;
    const f2 = 1.5 + rand() * 1.5;
    const p1 = rand() * Math.PI * 2;
    const p2 = rand() * Math.PI * 2;
    const src = alpha;
    const warped = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const sx = x + amp * Math.sin((2 * Math.PI * f1 * y) / n + p1);
        const sy = y + amp * Math.sin((2 * Math.PI * f2 * x) / n + p2);
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        const g = (xx: number, yy: number) =>
          xx < 0 || yy < 0 || xx >= n || yy >= n ? 0 : src[yy * n + xx];
        warped[y * n + x] =
          g(x0, y0) * (1 - fx) * (1 - fy) +
          g(x0 + 1, y0) * fx * (1 - fy) +
          g(x0, y0 + 1) * (1 - fx) * fy +
          g(x0 + 1, y0 + 1) * fx * fy;
      }
    }
    alpha = warped;
  }

  // 濃さのムラ: 筆圧（低周波）× 粒状感（画素ごと）
  const density = new Float32Array(n * n);
  const pressureNoise = valueNoise(n, n, 40, rand);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const pr = 1 - style.pressure * pressureNoise(x, y);
      const gr = 1 - ink.grain * rand();
      density[y * n + x] = pr * gr;
    }
  }
  return { alpha, density };
}

/** 「使わない」欄の書き込みを描く（黒・density を不透明度に使う）。欄の公称位置 (posX,posY)=字のマスの左上 mm */
function drawUnusedShape(
  ctx: CanvasRenderingContext2D,
  posX: number,
  posY: number,
  m: UnusedMarkSpec,
): void {
  const boxX = posX;
  const boxY = posY + CELL_SIZE;
  const cx = boxX + (m.xMm ?? CELL_SIZE / 2);
  const cy = boxY + UNUSED_HEIGHT / 2;
  ctx.save();
  ctx.fillStyle = `rgba(0,0,0,${m.density})`;
  ctx.strokeStyle = `rgba(0,0,0,${m.density})`;
  switch (m.shape) {
    case 'vline':
      ctx.fillRect(px(cx - m.widthMm / 2), px(cy - m.lengthMm / 2), px(m.widthMm), px(m.lengthMm));
      break;
    case 'hline':
      ctx.fillRect(px(cx - m.lengthMm / 2), px(cy - m.widthMm / 2), px(m.lengthMm), px(m.widthMm));
      break;
    case 'dot':
      ctx.beginPath();
      ctx.arc(px(cx), px(cy), px(m.widthMm / 2), 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'cross': {
      ctx.lineWidth = Math.max(1, px(m.widthMm));
      const hx = m.lengthMm / 2;
      // 欄の判定領域（内寄せ後）の高さの半分。UNUSED_HEIGHT が小さくても潰れないよう下限を置く
      const hy = Math.max(0.2, (UNUSED_HEIGHT - UNUSED_INNER_MARGIN_MM * 2) / 2);
      ctx.beginPath();
      ctx.moveTo(px(cx - hx), px(cy - hy));
      ctx.lineTo(px(cx + hx), px(cy + hy));
      ctx.moveTo(px(cx + hx), px(cy - hy));
      ctx.lineTo(px(cx - hx), px(cy + hy));
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/**
 * 欄の面積比を、パイプライン（cli/src/cell.rs の measure_unused_box_ratio）と同じ式で算出する。
 * 紙の白 = 255 の理想条件。劣化後の値は処理経路の側で決まる。
 */
export function expectedUnusedRatio(m: UnusedMarkSpec): number {
  const w = px(CELL_SIZE) + 40;
  const h = px(UNUSED_HEIGHT) + 40;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  // 欄を (20,20) に置いて描く（posY は字のマスの左上なので CELL_SIZE 引く）
  ctx.translate(20, 20 - px(CELL_SIZE));
  drawUnusedShape(ctx, 0, 0, m);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const d = ctx.getImageData(0, 0, w, h).data;
  const mm = UNUSED_INNER_MARGIN_MM;
  const x0 = Math.round(20 + px(mm));
  const y0 = Math.round(20 + px(mm));
  const x1 = Math.round(20 + px(CELL_SIZE - mm));
  const y1 = Math.round(20 + px(UNUSED_HEIGHT - mm));
  let ink = 0;
  let total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * w + x) * 4;
      const lum = d[o] * 0.299 + d[o + 1] * 0.587 + d[o + 2] * 0.114;
      if ((255 - lum) / 255 >= UNUSED_INK_DENSITY_MIN) ink++;
      total++;
    }
  }
  return ink / total;
}

export function pageChars(pageIdx: number): string[] {
  const start = pageIdx * CHARS_PER_PAGE;
  return HIRAGANA.slice(start, start + CHARS_PER_PAGE);
}

/** 劣化前のページ（PNG）と正解マスクを描く */
export async function renderClean(
  spec: CaseSpec,
): Promise<{ clean: Buffer; truth: Truth; expectedUnused: ExpectedUnused[] }> {
  const chars = pageChars(spec.pageIdx);
  const truth: Truth = { w: PAGE_W, h: PAGE_H, data: new Uint8Array(PAGE_W * PAGE_H) };
  const blank = new Set(spec.blankChars ?? []);
  const n = px(CELL_SIZE + GLYPH_PAD_MM * 2);
  const ink = INKS[spec.ink];
  const unusedBy = new Map<string, UnusedMarkSpec>();
  for (const u of spec.unused ?? []) unusedBy.set(`${u.charIdx}:${u.cellIdx}`, u);

  const hooks: PageHooks = {
    drawGlyph: (ctx, info) => {
      if (blank.has(info.charIdx)) return;
      const rand = mulberry32(mix(spec.seed, spec.pageIdx, info.charIdx));
      const { alpha, density } = glyphAlpha(info.char, n, spec.source, spec.ink, rand);
      const ox = Math.round(px(info.posX + CELL_SIZE / 2) - n / 2);
      const oy = Math.round(px(info.posY + CELL_SIZE / 2) - n / 2);
      const region = ctx.getImageData(ox, oy, n, n);
      const d = region.data;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const i = y * n + x;
          const a = alpha[i];
          if (a <= 0) continue;
          const c = a * ink.opacity * density[i];
          const o = i * 4;
          for (let k = 0; k < 3; k++) {
            d[o + k] = d[o + k] * (1 - c * (1 - ink.rgb[k] / 255));
          }
          if (a > 0.5) truth.data[(oy + y) * PAGE_W + (ox + x)] = 1;
        }
      }
      ctx.putImageData(region, ox, oy);
    },
    drawUnused: (ctx, info) => {
      const m = unusedBy.get(`${info.charIdx}:${info.cellIdx}`);
      if (m) drawUnusedShape(ctx, info.posX, info.posY, m);
    },
  };

  const clean = await generatePage(
    spec.pageIdx,
    chars,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    hooks,
  );
  const expectedUnused = (spec.unused ?? []).map((u) => {
    const ratio = expectedUnusedRatio(u);
    return {
      charIdx: u.charIdx,
      cellIdx: u.cellIdx,
      ratio,
      shouldMark: ratio >= UNUSED_INK_AREA_MIN,
    };
  });
  return { clean, truth, expectedUnused };
}

export async function renderCase(spec: CaseSpec): Promise<RenderedCase> {
  const { clean, truth, expectedUnused } = await renderClean(spec);
  const image = await applyDegrades(clean, spec.degrade, spec.seed);
  return { spec, image, clean, truth, chars: pageChars(spec.pageIdx), expectedUnused };
}

/** 正面座標でのセル crop（パイプラインの extract_cell_image_raw と同じ位置・大きさ） */
export function cellCrop(posX: number, posY: number): { x: number; y: number; size: number } {
  return {
    x: Math.round(px(posX + CELL_CROP_MARGIN)),
    y: Math.round(px(posY + CELL_CROP_MARGIN)),
    size: Math.round(px(CELL_CROP_SIZE)),
  };
}
