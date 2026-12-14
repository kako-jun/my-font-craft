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

  it('負のケース: パイプラインがグリフを落とした字（字を書かなかったマス）は欠けとして出る', async () => {
    const rc = await renderCase({
      id: 'loop-negative',
      seed: 0x141,
      pageIdx: 0,
      source: 'print',
      ink: 'black-pen',
      degrade: [],
      blankChars: [3, 10],
    });
    const app = await runAppRoute([rc], 'LoopNegative');
    const cov = computeCoverage(opentype.parse(app.ttf), pageChars(0));
    const chars = pageChars(0);
    expect(cov.missing).toEqual([chars[3], chars[10]]);
    expect(cov.covered).toHaveLength(45);
  });
});
