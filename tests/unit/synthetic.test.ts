/**
 * 合成テストデータ生成器（#141）の決定論と、v4 の処理経路での代表ケース。
 * 全組合せは `npm run test:synthetic-matrix`（CI に載せない）。
 */
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { representativeCases } from '../synthetic/cases';
import { measureCase, verdict, wasmAvailable } from '../synthetic/measure';
import { renderCase } from '../synthetic/render';
import type { CaseSpec } from '../synthetic/spec';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const SPEC: CaseSpec = {
  id: 'determinism',
  seed: 0x141,
  pageIdx: 0,
  source: 'hand',
  ink: 'pencil-hb',
  degrade: [
    { id: 'perspective', severity: 1 },
    { id: 'jpeg420', severity: 1 },
  ],
  unused: [{ charIdx: 0, cellIdx: 0, shape: 'vline', widthMm: 0.5, lengthMm: 1.6, density: 1 }],
};

describe('合成テストデータ生成器: 決定論', () => {
  it('同じシード・同じ spec なら同じ画像（バイト一致）・同じ正解マスク', async () => {
    const a = await renderCase(SPEC);
    const b = await renderCase(SPEC);
    expect(sha(a.image.bytes)).toBe(sha(b.image.bytes));
    expect(sha(Buffer.from(a.truth.data))).toBe(sha(Buffer.from(b.truth.data)));
  });

  it('シードが違えば画像も違う', async () => {
    const a = await renderCase(SPEC);
    const b = await renderCase({ ...SPEC, seed: 0x142 });
    expect(sha(a.image.bytes)).not.toBe(sha(b.image.bytes));
  });

  it('軸（字の出どころ・インク・劣化）の切り替えで画像が変わる', async () => {
    const base = await renderCase({ ...SPEC, degrade: [] });
    const other = [
      { ...SPEC, degrade: [], source: 'brush' as const },
      { ...SPEC, degrade: [], ink: 'cyan-pen' as const },
      { ...SPEC, degrade: [{ id: 'blur' as const, severity: 1 as const }] },
    ];
    for (const o of other) {
      expect(sha((await renderCase(o)).image.bytes)).not.toBe(sha(base.image.bytes));
    }
  });
});

// WASM は CI では事前にビルドされる。ローカルで未ビルドなら代表ケースだけスキップする
// CI では WASM が無い＝ビルド手順の欠落なので、スキップせず失敗させる
const skipWasm = !wasmAvailable() && !process.env.CI;
describe.skipIf(skipWasm)('合成テストデータ: v4 の処理経路（代表ケース）', () => {
  for (const spec of representativeCases()) {
    it(`${spec.id}: 受理され、再現率と空セル誤検出が基準内`, async () => {
      const m = await measureCase(await renderCase(spec));
      const v = verdict(m);
      expect(v.reasons).toEqual([]);
      expect(m.writtenCells).toBeGreaterThan(40);
      if (spec.unused) {
        // 印あり・空欄の両方が期待どおり読まれていること（verdict の不一致検査に加えて明示）
        expect(m.unusedChecks.map((u) => u.observedMarked)).toEqual([true, false]);
      }
    });
  }
});
