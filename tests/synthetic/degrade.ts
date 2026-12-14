/**
 * 劣化（軸2）の適用（#141）。ページ画像（PNG）に、指定された劣化を決定論的に重ねる。
 *
 * 適用順は固定（指定順に依存しない）:
 *   紙の色むら → カール → 彩度低下/モノクロ → スキャナ風ノイズ → 影 → ぼけ → 透視（木目背景）→ JPEG
 * 各劣化の強さは severity（1 = 実写の範囲、2 = それを超える）で決まる。
 */

import { createCanvas, loadImage } from 'canvas';
import { distortPng, generateWoodTexture, type DistortOptions } from '../fixtures/distort';
import { applyLighting, mulberry32 } from '../fixtures/postprocess';
import type { DegradeId, DegradeSpec, Severity } from './spec';

export interface RawImage {
  w: number;
  h: number;
  /** RGBA */
  data: Uint8ClampedArray;
}

export interface EncodedImage {
  bytes: Buffer;
  ext: 'png' | 'jpg';
}

/**
 * 強さごとのパラメータ表（[severity1, severity2]）。docs に載せる値の正本はここ。
 * 幾何系（perspective / tilt-shadow / wood）は排他: 同時に指定すると wood > perspective >
 * tilt-shadow の順で1つだけ適用される。重ねたい場合は別ケースにする。
 */
export const DEGRADE_PARAMS = {
  /** 台形歪み・回転（度）・余白 */
  perspective: [
    { trapezoid: 0.03, rotateDeg: 1.5 },
    { trapezoid: 0.07, rotateDeg: 4 },
  ],
  /** 透視＋影。gradient=上下の明度差、band=影の帯の暗さ（乗算）、contrast=コントラスト */
  'tilt-shadow': [
    { trapezoid: 0.03, rotateDeg: 1.5, gradient: 0.25, band: 0.78, contrast: 0.8 },
    { trapezoid: 0.07, rotateDeg: 4, gradient: 0.45, band: 0.6, contrast: 0.65 },
  ],
  /** カール: 端でのずれ（px@300dpi）と、曲がりに伴う明度の落ち（0..1） */
  curl: [
    { amplitudePx: 14, shade: 0.06 },
    { amplitudePx: 36, shade: 0.15 },
  ],
  /** ぼけ: 箱ぼかしの半径（px）と回数 */
  blur: [
    { radius: 1, passes: 1 },
    { radius: 2, passes: 2 },
  ],
  /** JPEG: 品質（4:2:0 固定） */
  jpeg420: [{ quality: 0.75 }, { quality: 0.4 }],
  /** 彩度低下: 元の彩度に掛ける係数 */
  desaturate: [{ factor: 0.5 }, { factor: 0.15 }],
  /** 紙の色むら: 低周波の明度ムラ振幅と、色かぶり（R-B の差）*/
  'paper-uneven': [
    { amplitude: 0.05, tint: 10 },
    { amplitude: 0.13, tint: 28 },
  ],
  /** 木目背景＋透視 */
  wood: [
    { trapezoid: 0.03, rotateDeg: 1.5, padding: 300 },
    { trapezoid: 0.06, rotateDeg: 3.5, padding: 300 },
  ],
  /** モノクロ印刷: 灰色化＋コントラスト（1 = 変化なし）＋紙の薄いグレー化 */
  'mono-print': [
    { contrast: 1.0, paperGray: 238 },
    { contrast: 0.85, paperGray: 215 },
  ],
  /** スキャナ風: ノイズ標準偏差・軽いぼけ半径・ガンマ */
  scanner: [
    { sigma: 3, blurRadius: 0, gamma: 1.05 },
    { sigma: 8, blurRadius: 1, gamma: 1.2 },
  ],
  /** ほこり（#144）: ページ全体に散らす小さな暗い点の個数と最大半径（px@300dpi。半径 1〜1.5 は面積 5〜9px） */
  dust: [
    { count: 1500, radiusMax: 1.5 },
    { count: 4000, radiusMax: 2.2 },
  ],
  /**
   * 紙の配置（#157）。木目背景の上で、紙を面内で回す／枠いっぱいに写さない。
   * rot*: marker-compare.ts の R10/R20/R30 と同じ（縮小 0.72・余白 450）。小さく写し、30° でも紙の四隅が枠に収まる。
   * small-paper: 紙が枠の約 75〜80%（幅 0.73・高さ 0.79）で、12° 回す（5〜8° は現行でも通る。12° で TopLeft 棄却）。
   */
  rot10: [{ trapezoid: 0.03, rotateDeg: 10, scale: 0.72, padding: 450 }],
  rot20: [{ trapezoid: 0.03, rotateDeg: 20, scale: 0.72, padding: 450 }],
  rot30: [{ trapezoid: 0.03, rotateDeg: 30, scale: 0.72, padding: 450 }],
  'small-paper': [{ trapezoid: 0.04, rotateDeg: 12, scale: 0.95, padding: 360 }],
} as const;

/** 紙の配置を変える劣化（木目背景の上に置く）。ほかの幾何劣化より優先して適用する */
export const PLACEMENT_IDS = ['rot10', 'rot20', 'rot30', 'small-paper'] as const;

function sev(s: Severity): 0 | 1 {
  return (s - 1) as 0 | 1;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

export async function decode(png: Buffer): Promise<RawImage> {
  const img = await loadImage(png);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const id = ctx.getImageData(0, 0, img.width, img.height);
  return { w: img.width, h: img.height, data: id.data };
}

export function encodePng(img: RawImage): Buffer {
  const canvas = createCanvas(img.w, img.h);
  const ctx = canvas.getContext('2d');
  const id = ctx.createImageData(img.w, img.h);
  id.data.set(img.data);
  ctx.putImageData(id, 0, 0);
  return canvas.toBuffer('image/png');
}

/** 低周波の値ノイズ（0..1）。格子点に乱数を置いて双線形補間する */
export function valueNoise(
  w: number,
  h: number,
  cellPx: number,
  rand: () => number,
): (x: number, y: number) => number {
  const gw = Math.ceil(w / cellPx) + 2;
  const gh = Math.ceil(h / cellPx) + 2;
  const grid = new Float32Array(gw * gh);
  for (let i = 0; i < grid.length; i++) grid[i] = rand();
  return (x, y) => {
    const fx = x / cellPx;
    const fy = y / cellPx;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const sx = tx * tx * (3 - 2 * tx);
    const sy = ty * ty * (3 - 2 * ty);
    const a = grid[iy * gw + ix];
    const b = grid[iy * gw + ix + 1];
    const c = grid[(iy + 1) * gw + ix];
    const d = grid[(iy + 1) * gw + ix + 1];
    return a * (1 - sx) * (1 - sy) + b * sx * (1 - sy) + c * (1 - sx) * sy + d * sx * sy;
  };
}

/** RGB の箱ぼかし（分離型・端はクランプ） */
export function boxBlur(img: RawImage, radius: number): void {
  if (radius <= 0) return;
  const { w, h, data } = img;
  const tmp = new Float32Array(w * h * 3);
  const win = radius * 2 + 1;
  // 横
  for (let y = 0; y < h; y++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += data[(y * w + Math.min(w - 1, Math.max(0, k))) * 4 + c];
      }
      for (let x = 0; x < w; x++) {
        tmp[(y * w + x) * 3 + c] = sum / win;
        const addX = Math.min(w - 1, x + radius + 1);
        const subX = Math.max(0, x - radius);
        sum += data[(y * w + addX) * 4 + c] - data[(y * w + subX) * 4 + c];
      }
    }
  }
  // 縦
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += tmp[(Math.min(h - 1, Math.max(0, k)) * w + x) * 3 + c];
      }
      for (let y = 0; y < h; y++) {
        data[(y * w + x) * 4 + c] = clamp255(sum / win);
        const addY = Math.min(h - 1, y + radius + 1);
        const subY = Math.max(0, y - radius);
        sum += tmp[(addY * w + x) * 3 + c] - tmp[(subY * w + x) * 3 + c];
      }
    }
  }
}

function applyPaperUneven(img: RawImage, s: Severity, rand: () => number): void {
  const p = DEGRADE_PARAMS['paper-uneven'][sev(s)];
  const { w, h, data } = img;
  const noise = valueNoise(w, h, 420, rand);
  const tintNoise = valueNoise(w, h, 700, rand);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const m = 1 - p.amplitude * noise(x, y);
      const t = (tintNoise(x, y) - 0.5) * p.tint; // 暖色寄り(+)〜寒色寄り(-)
      data[o] = clamp255(data[o] * m + t);
      data[o + 1] = clamp255(data[o + 1] * m);
      data[o + 2] = clamp255(data[o + 2] * m - t);
    }
  }
}

function applyCurl(img: RawImage, s: Severity): void {
  const p = DEGRADE_PARAMS.curl[sev(s)];
  const { w, h, data } = img;
  const src = new Uint8ClampedArray(data);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 右端に向かって二次で曲がる円筒状のカール（x が右へ行くほど縦にずれ、暗くなる）
      const u = x / (w - 1);
      const t = u * u;
      const sy = y - p.amplitudePx * t * Math.sin((Math.PI * y) / h);
      const y0 = Math.floor(sy);
      const fy = sy - y0;
      const ya = Math.min(h - 1, Math.max(0, y0));
      const yb = Math.min(h - 1, Math.max(0, y0 + 1));
      const o = (y * w + x) * 4;
      const shade = 1 - p.shade * t;
      for (let c = 0; c < 3; c++) {
        const v = src[(ya * w + x) * 4 + c] * (1 - fy) + src[(yb * w + x) * 4 + c] * fy;
        data[o + c] = clamp255(v * shade);
      }
    }
  }
}

function applyDesaturate(img: RawImage, factor: number): void {
  const { w, h, data } = img;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const l = data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114;
    for (let c = 0; c < 3; c++) data[o + c] = clamp255(l + (data[o + c] - l) * factor);
  }
}

function applyMono(img: RawImage, s: Severity): void {
  const p = DEGRADE_PARAMS['mono-print'][sev(s)];
  applyDesaturate(img, 0);
  const { w, h, data } = img;
  const scale = p.paperGray / 255;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    for (let c = 0; c < 3; c++) {
      // コントラスト低下 + 紙の白がグレーになる（白を paperGray に押し下げる）
      const v = 128 + (data[o + c] - 128) * p.contrast;
      data[o + c] = clamp255(v * scale);
    }
  }
}

function applyScanner(img: RawImage, s: Severity, rand: () => number): void {
  const p = DEGRADE_PARAMS.scanner[sev(s)];
  const { w, h, data } = img;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    // ガウスノイズ（Box-Muller）。輝度にだけ同じ値を足す（カラーノイズは出さない）
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    const n = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * p.sigma;
    for (let c = 0; c < 3; c++) {
      const v = 255 * Math.pow(data[o + c] / 255, p.gamma);
      data[o + c] = clamp255(v + n);
    }
  }
  boxBlur(img, p.blurRadius);
}

function applyDust(img: RawImage, s: Severity, rand: () => number): void {
  const p = DEGRADE_PARAMS.dust[sev(s)];
  const { w, h, data } = img;
  for (let n = 0; n < p.count; n++) {
    const cx = rand() * w;
    const cy = rand() * h;
    const r = 1 + rand() * (p.radiusMax - 1);
    const dark = 30 + rand() * 60;
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 > r * r) continue;
        const o = (y * w + x) * 4;
        data[o] = data[o + 1] = data[o + 2] = dark;
      }
    }
  }
}

function distortOpts(
  trapezoid: number,
  rotateDeg: number,
  padding: number,
  pageSeedSign: number,
): DistortOptions {
  return {
    rotateDeg: rotateDeg * pageSeedSign,
    trapezoid,
    scale: 0.95,
    padding,
    background: [96, 96, 96],
  };
}

/**
 * 劣化を適用してエンコードする。
 * degrade が空ならそのまま PNG（再エンコードしない）。
 */
export async function applyDegrades(
  png: Buffer,
  degrades: DegradeSpec[],
  seed: number,
): Promise<EncodedImage> {
  if (degrades.length === 0) return { bytes: png, ext: 'png' };
  const rand = mulberry32((seed ^ 0x5bd1e995) >>> 0);
  const find = (id: DegradeId) => degrades.find((d) => d.id === id);

  // 回転方向はシードで決める（片寄り防止）
  const sign = rand() < 0.5 ? 1 : -1;

  const needsRaster =
    find('paper-uneven') ||
    find('curl') ||
    find('desaturate') ||
    find('mono-print') ||
    find('scanner') ||
    find('dust') ||
    find('tilt-shadow') ||
    find('blur');

  let bytes = png;
  if (needsRaster) {
    const img = await decode(png);
    const pu = find('paper-uneven');
    if (pu) applyPaperUneven(img, pu.severity, rand);
    const cu = find('curl');
    if (cu) applyCurl(img, cu.severity);
    const ds = find('desaturate');
    if (ds) applyDesaturate(img, DEGRADE_PARAMS.desaturate[sev(ds.severity)].factor);
    const mo = find('mono-print');
    if (mo) applyMono(img, mo.severity);
    const sc = find('scanner');
    if (sc) applyScanner(img, sc.severity, rand);
    const du = find('dust');
    if (du) applyDust(img, du.severity, rand);
    bytes = encodePng(img);

    const ts = find('tilt-shadow');
    if (ts) {
      const p = DEGRADE_PARAMS['tilt-shadow'][sev(ts.severity)];
      bytes = await applyLighting(bytes, {
        gradient: p.gradient,
        contrast: p.contrast,
        shadowBandCenter: 0.35 + rand() * 0.3,
        shadowBandHeight: 0.14,
        shadowBandStrength: p.band,
      });
    }
    const bl = find('blur');
    if (bl) {
      const p = DEGRADE_PARAMS.blur[sev(bl.severity)];
      const img2 = await decode(bytes);
      for (let i = 0; i < p.passes; i++) boxBlur(img2, p.radius);
      bytes = encodePng(img2);
    }
  }

  // 幾何: 透視 / 傾き＋影 / 木目背景
  const pe = find('perspective');
  const ts = find('tilt-shadow');
  const wo = find('wood');
  const pl = PLACEMENT_IDS.map((id) => find(id)).find((d) => d !== undefined);
  if (pl) {
    const p = DEGRADE_PARAMS[pl.id as (typeof PLACEMENT_IDS)[number]][0];
    bytes = await distortPng(bytes, {
      rotateDeg: p.rotateDeg * sign,
      trapezoid: p.trapezoid,
      scale: p.scale,
      padding: p.padding,
      background: [96, 96, 96],
      backgroundTexture: (ow, oh) => generateWoodTexture(ow, oh, 0x0132 + (seed & 0xff)),
    });
  } else if (wo) {
    const p = DEGRADE_PARAMS.wood[sev(wo.severity)];
    bytes = await distortPng(bytes, {
      ...distortOpts(p.trapezoid, p.rotateDeg, p.padding, sign),
      backgroundTexture: (ow, oh) => generateWoodTexture(ow, oh, 0x0132 + (seed & 0xff)),
    });
  } else if (pe) {
    const p = DEGRADE_PARAMS.perspective[sev(pe.severity)];
    bytes = await distortPng(bytes, distortOpts(p.trapezoid, p.rotateDeg, 200, sign));
  } else if (ts) {
    const p = DEGRADE_PARAMS['tilt-shadow'][sev(ts.severity)];
    bytes = await distortPng(bytes, distortOpts(p.trapezoid, p.rotateDeg, 200, sign));
  }

  const jp = find('jpeg420');
  if (jp) {
    const img = await loadImage(bytes);
    const canvas = createCanvas(img.width, img.height);
    canvas.getContext('2d').drawImage(img, 0, 0);
    const q = DEGRADE_PARAMS.jpeg420[sev(jp.severity)].quality;
    const jpg = canvas.toBuffer('image/jpeg', { quality: q, chromaSubsampling: true });
    return { bytes: jpg, ext: 'jpg' };
  }
  return { bytes, ext: 'png' };
}
