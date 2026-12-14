/**
 * 試し刷り描画（src/lib/render/specimen.ts）と、取り置きシードの分離（#149）。
 * 描画はブラウザ・Node 共通のモジュール。Node では node-canvas を createCanvas に渡す。
 */
import { createHash } from 'node:crypto';
import { createCanvas } from 'canvas';
import opentype from 'opentype.js';
import { describe, it, expect } from 'vitest';
import '../helpers/canvas-polyfill';
import { buildFont, type VectorGlyph } from '../../src/lib/font/builder';
import {
  computeCoverage,
  renderSpecimen,
  type CanvasLike,
  type SpecimenFont,
} from '../../src/lib/render/specimen';
import { buildFontDeterministic, FIXED_TIME_MS } from '../synthetic/pipeline';
import { DEV_SEEDS, HOLDOUT_SEED_NAMES, holdoutSeeds, seedFromName } from '../synthetic/seeds';

function square(unicode: number): VectorGlyph {
  return {
    name: `uni${unicode.toString(16).toUpperCase()}`,
    unicode,
    advanceWidth: 1000,
    paths: [
      [
        { type: 'M', x: 200, y: 100 },
        { type: 'L', x: 800, y: 100 },
        { type: 'L', x: 800, y: 700 },
        { type: 'L', x: 200, y: 700 },
        { type: 'Z', x: 200, y: 100 },
      ],
    ],
  };
}

async function tinyFont(unicodes: number[]): Promise<SpecimenFont> {
  const buf = await buildFont({ familyName: 'Tiny', glyphs: unicodes.map(square) });
  return opentype.parse(buf);
}

type Png = CanvasLike & { toBuffer(t: 'image/png'): Buffer };
const make = (w: number, h: number) => createCanvas(w, h) as unknown as Png;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('全字カバーの判定', () => {
  it('入っていない字を欠けとして一覧する（重複は1回）', async () => {
    const font = await tinyFont([0x3042, 0x3044]);
    const cov = computeCoverage(font, ['あ', 'い', 'う', 'う', 'え']);
    expect(cov.covered).toEqual(['あ', 'い']);
    expect(cov.missing).toEqual(['う', 'え']);
  });
});

describe('試し刷り描画', () => {
  it('同じフォント・設定なら同じ画像（決定論）。欠けた字があれば画像が変わる', async () => {
    const full = await tinyFont([0x3042, 0x3044, 0x3046]);
    const part = await tinyFont([0x3042, 0x3044]);
    const opts = {
      createCanvas: make,
      gridChars: ['あ', 'い', 'う'],
      texts: [{ label: 't', text: 'あいう' }],
    };
    const a = renderSpecimen(full, opts).toBuffer('image/png');
    const b = renderSpecimen(full, opts).toBuffer('image/png');
    const c = renderSpecimen(part, opts).toBuffer('image/png');
    expect(sha(a)).toBe(sha(b));
    expect(sha(a)).not.toBe(sha(c));
  });

  it('既定の文章（いろは歌・カタカナ・pangram・数字・句読点）を組んで画像にできる', async () => {
    const font = await tinyFont([0x3042]);
    const canvas = renderSpecimen(font, { createCanvas: make, gridChars: ['あ', 'い'] });
    expect(canvas.width).toBe(1000);
    expect(canvas.height).toBeGreaterThan(300);
  });
});

/** 欠けた字の赤枠（#d40000）の画素数 */
function redPixels(c: Png): number {
  const ctx = c.getContext('2d')!;
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] > 180 && d[i + 1] < 60 && d[i + 2] < 60) n++;
  return n;
}

describe('欠けた字の赤枠（一覧・文章それぞれ）', () => {
  it('全字一覧: 欠けがあれば赤枠が出て、無ければ出ない', async () => {
    const full = await tinyFont([0x3042, 0x3044, 0x3046]);
    const part = await tinyFont([0x3042, 0x3044]);
    const opts = { createCanvas: make, gridChars: ['あ', 'い', 'う'], texts: [] };
    expect(redPixels(renderSpecimen(full, opts))).toBe(0);
    expect(redPixels(renderSpecimen(part, opts))).toBeGreaterThan(100);
  });

  it('文章: 欠けがあれば赤枠が出て、無ければ出ない', async () => {
    const full = await tinyFont([0x3042, 0x3046]);
    const part = await tinyFont([0x3042]);
    const opts = { createCanvas: make, texts: [{ label: 't', text: 'あう' }] };
    expect(redPixels(renderSpecimen(full, opts))).toBe(0);
    expect(redPixels(renderSpecimen(part, opts))).toBeGreaterThan(100);
  });
});

describe('TTF のバイト列の決定論', () => {
  it('buildFontDeterministic は同じグリフから同じバイト列を作り、Date を元に戻す', async () => {
    const before = Date.prototype.getTime;
    const a = await buildFontDeterministic({ familyName: 'T', glyphs: [square(0x3042)] });
    const b = await buildFontDeterministic({ familyName: 'T', glyphs: [square(0x3042)] });
    expect(sha(Buffer.from(a))).toBe(sha(Buffer.from(b)));
    expect(Date.prototype.getTime).toBe(before);
    // 時刻が固定されていること自体を直接確かめる（同じ秒内に2回作れば固定が無くても一致しうるため）
    const head = opentype.parse(a).tables.head as { created: number; modified: number };
    const expected = FIXED_TIME_MS / 1000; // opentype.js は読み込み時に Unix 秒へ戻す
    expect(head.modified).toBe(expected);
    expect(head.created).toBe(expected);
  });
});

describe('シードの分離', () => {
  it('取り置きシードは名前から決まり、直す側のシードと重ならない', () => {
    expect(holdoutSeeds()).toEqual(HOLDOUT_SEED_NAMES.map(seedFromName));
    expect(new Set(holdoutSeeds()).size).toBe(HOLDOUT_SEED_NAMES.length);
    for (const s of holdoutSeeds()) expect(DEV_SEEDS).not.toContain(s);
  });
});
