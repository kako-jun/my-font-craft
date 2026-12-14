/**
 * 自己改善ループの軽い検証（#149）: アプリと同じ経路（processImages → buildFont）で
 * 合成ページから TTF を作り、対象文字がすべて入っていること（全字カバー）を機械判定する。
 * 全ケースは `npm run loop`（CI に載せない）。
 */
import opentype from 'opentype.js';
import { describe, it, expect } from 'vitest';
import '../helpers/canvas-polyfill';
import { computeCoverage } from '../../src/lib/render/specimen';
import { wasmAvailable } from '../synthetic/measure';
import { runAppRoute } from '../synthetic/pipeline';
import { pageChars, renderCase } from '../synthetic/render';

// CI では WASM が無い＝ビルド手順の欠落なので、スキップせず失敗させる
const skipWasm = !wasmAvailable() && !process.env.CI;

describe.skipIf(skipWasm)('ループ: 合成ページ → アプリ経路 → TTF の全字カバー', () => {
  it('活字×劣化なしの 1 ページ目は、47 字すべてがグリフとして入る', async () => {
    const rc = await renderCase({
      id: 'loop-light',
      seed: 0x141,
      pageIdx: 0,
      source: 'print',
      ink: 'black-pen',
      degrade: [],
    });
    const app = await runAppRoute([rc], 'LoopLight');
    const font = opentype.parse(app.ttf);
    const cov = computeCoverage(font, pageChars(0));
    expect(cov.missing).toEqual([]);
    expect(cov.covered).toHaveLength(47);
  });
});
