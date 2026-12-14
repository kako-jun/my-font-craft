import { describe, it, expect } from 'vitest';
import {
  mergeScanIntoExisting,
  mergeImportIntoExisting,
  restoreUnusedExcluded,
  mergeUnusedExcluded,
  computeMissingChars,
} from '../../src/lib/merge';
import type { GlyphStatus, UnusedExcludedGlyph } from '../../src/lib/scanner/processor';
import type { VectorGlyph } from '../../src/lib/font/builder';

function makeStatus(char: string, status: 'found' | 'empty' | 'imported'): GlyphStatus {
  return {
    char,
    unicode: char.codePointAt(0)!,
    pageIndex: 0,
    row: 0,
    col: 0,
    status,
  };
}

function makeGlyph(char: string, alt?: number): VectorGlyph {
  const unicode = char.codePointAt(0)!;
  const hex = unicode.toString(16).toUpperCase().padStart(4, '0');
  return {
    name: alt ? `uni${hex}.alt${alt}` : `uni${hex}`,
    unicode: alt ? undefined : unicode,
    paths: [],
    advanceWidth: 1000,
  };
}

describe('mergeScanIntoExisting', () => {
  it('found が imported を上書きする', () => {
    const prevStatuses = [makeStatus('あ', 'imported'), makeStatus('い', 'imported')];
    const prevGlyphs = [makeGlyph('あ'), makeGlyph('い')];
    const newStatuses = [makeStatus('あ', 'found')];
    const newGlyphs = [makeGlyph('あ')];

    const result = mergeScanIntoExisting(prevStatuses, prevGlyphs, newStatuses, newGlyphs);

    expect(result.statuses[0].status).toBe('found');
    expect(result.statuses[1].status).toBe('imported');
    expect(result.glyphs).toHaveLength(2);
  });

  it('found が empty を上書きする', () => {
    const prevStatuses = [makeStatus('あ', 'empty')];
    const prevGlyphs: VectorGlyph[] = [];
    const newStatuses = [makeStatus('あ', 'found')];
    const newGlyphs = [makeGlyph('あ')];

    const result = mergeScanIntoExisting(prevStatuses, prevGlyphs, newStatuses, newGlyphs);

    expect(result.statuses[0].status).toBe('found');
    expect(result.glyphs).toHaveLength(1);
  });

  it('found は既存の found を後勝ちで上書きする (Issue #93)', () => {
    const prevStatuses = [makeStatus('あ', 'found')];
    const prevGlyph = makeGlyph('あ');
    prevGlyph.advanceWidth = 800; // 旧
    const prevGlyphs = [prevGlyph];

    const newStatusObj = makeStatus('あ', 'found');
    newStatusObj.pageIndex = 7; // 識別用に値を変える
    const newGlyph = makeGlyph('あ');
    newGlyph.advanceWidth = 1200; // 新
    const newStatuses = [newStatusObj];
    const newGlyphs = [newGlyph];

    const result = mergeScanIntoExisting(prevStatuses, prevGlyphs, newStatuses, newGlyphs);

    expect(result.statuses[0].status).toBe('found');
    // 後の status オブジェクト（pageIndex=7）に置き換わっている
    expect(result.statuses[0].pageIndex).toBe(7);
    expect(result.glyphs).toHaveLength(1);
    // 新しいグリフが採用されている
    expect(result.glyphs[0].advanceWidth).toBe(1200);
  });

  it('alt-variant もベースグリフが上書きされたら除外する', () => {
    const prevStatuses = [makeStatus('あ', 'imported')];
    const prevGlyphs = [makeGlyph('あ'), makeGlyph('あ', 1)];
    const newStatuses = [makeStatus('あ', 'found')];
    const newGlyphs = [makeGlyph('あ')];

    const result = mergeScanIntoExisting(prevStatuses, prevGlyphs, newStatuses, newGlyphs);

    expect(result.glyphs).toHaveLength(1);
    expect(result.glyphs[0].name).toBe('uni3042');
    expect(result.glyphs.find((g) => g.name.includes('.alt'))).toBeUndefined();
  });

  it('画像由来 (found) の alt も後勝ちで上書きされて除外される (Issue #93)', () => {
    // 既存: 画像由来のベース + alt1
    const prevStatuses = [makeStatus('あ', 'found')];
    const prevGlyphs = [makeGlyph('あ'), makeGlyph('あ', 1)];
    // 新スキャン: ベースのみ（alt なし）
    const newStatuses = [makeStatus('あ', 'found')];
    const newGlyphs = [makeGlyph('あ')];

    const result = mergeScanIntoExisting(prevStatuses, prevGlyphs, newStatuses, newGlyphs);

    expect(result.glyphs).toHaveLength(1);
    expect(result.glyphs[0].name).toBe('uni3042');
    expect(result.glyphs.find((g) => g.name.includes('.alt'))).toBeUndefined();
  });

  it('新スキャンの alt-variant も後勝ちで採用される (Issue #93 / レビューM2)', () => {
    // 既存: ベースのみ
    const prev = makeGlyph('あ');
    prev.advanceWidth = 800;
    const prevStatuses = [makeStatus('あ', 'found')];
    const prevGlyphs = [prev];
    // 新スキャン: ベース + alt1 + alt2
    const newBase = makeGlyph('あ');
    newBase.advanceWidth = 1500;
    const newAlt1 = makeGlyph('あ', 1);
    const newAlt2 = makeGlyph('あ', 2);
    const newStatuses = [makeStatus('あ', 'found')];
    const newGlyphs = [newBase, newAlt1, newAlt2];

    const result = mergeScanIntoExisting(prevStatuses, prevGlyphs, newStatuses, newGlyphs);

    // ベース置換 + alt 2件追加 = 計3件
    expect(result.glyphs).toHaveLength(3);
    expect(result.glyphs[0].advanceWidth).toBe(1500);
    expect(result.glyphs.filter((g) => g.name.includes('.alt'))).toHaveLength(2);
  });
});

describe('mergeImportIntoExisting', () => {
  it('empty を imported で埋める', () => {
    const prevStatuses = [makeStatus('あ', 'found'), makeStatus('い', 'empty')];
    const prevGlyphs = [makeGlyph('あ')];
    const importedStatuses = [makeStatus('あ', 'imported'), makeStatus('い', 'imported')];
    const importedGlyphs = [makeGlyph('あ'), makeGlyph('い')];

    const result = mergeImportIntoExisting(
      prevStatuses,
      prevGlyphs,
      importedStatuses,
      importedGlyphs,
    );

    expect(result.statuses[0].status).toBe('found');
    expect(result.statuses[1].status).toBe('imported');
    expect(result.glyphs).toHaveLength(2);
  });

  it('found は imported で上書きされない', () => {
    const prevStatuses = [makeStatus('あ', 'found')];
    const prevGlyphs = [makeGlyph('あ')];
    const importedStatuses = [makeStatus('あ', 'imported')];
    const importedGlyphs = [makeGlyph('あ')];

    const result = mergeImportIntoExisting(
      prevStatuses,
      prevGlyphs,
      importedStatuses,
      importedGlyphs,
    );

    expect(result.statuses[0].status).toBe('found');
    expect(result.glyphs).toHaveLength(1);
  });

  it('二重インポートで重複しない', () => {
    const prevStatuses = [makeStatus('あ', 'imported')];
    const prevGlyphs = [makeGlyph('あ')];
    const importedStatuses = [makeStatus('あ', 'imported')];
    const importedGlyphs = [makeGlyph('あ')];

    const result = mergeImportIntoExisting(
      prevStatuses,
      prevGlyphs,
      importedStatuses,
      importedGlyphs,
    );

    expect(result.statuses).toHaveLength(1);
    expect(result.glyphs).toHaveLength(1);
  });

  it('imported は新しい imported で後勝ち上書きされる (Issue #93 / レビューM1)', () => {
    const prev = makeGlyph('あ');
    prev.advanceWidth = 700;
    const prevStatuses = [makeStatus('あ', 'imported')];
    const prevGlyphs = [prev];

    const next = makeGlyph('あ');
    next.advanceWidth = 1300;
    const importedStatuses = [makeStatus('あ', 'imported')];
    importedStatuses[0].pageIndex = 5;
    const importedGlyphs = [next];

    const result = mergeImportIntoExisting(
      prevStatuses,
      prevGlyphs,
      importedStatuses,
      importedGlyphs,
    );

    expect(result.statuses[0].pageIndex).toBe(5);
    expect(result.glyphs).toHaveLength(1);
    expect(result.glyphs[0].advanceWidth).toBe(1300);
  });
});

// ── 「使わない」印で除外した字（#142） ──

const SQUARE = [
  { type: 'M' as const, x: 0, y: 0 },
  { type: 'L' as const, x: 100, y: 0 },
  { type: 'L' as const, x: 100, y: 100 },
  { type: 'Z' as const, x: 0, y: 0 },
];

function makeExcluded(char: string, pageIndex = 1, cellIndex = 1): UnusedExcludedGlyph {
  const unicode = char.codePointAt(0)!;
  return {
    char,
    unicode,
    pageIndex,
    row: 2,
    col: 3,
    cellIndex,
    cellImageDataUrl: `data:excluded-${char}-${pageIndex}`,
    glyph: {
      name: `uni${unicode.toString(16).toUpperCase().padStart(4, '0')}`,
      unicode,
      paths: [SQUARE],
      advanceWidth: 1000,
    },
  };
}

describe('restoreUnusedExcluded', () => {
  it('除外されていた字をベースグリフとして足し、ステータスを found にする', () => {
    const item = makeExcluded('あ');
    const r = restoreUnusedExcluded([makeStatus('あ', 'empty')], [], item);
    expect(r.statuses).toHaveLength(1);
    expect(r.statuses[0]).toMatchObject({
      char: 'あ',
      status: 'found',
      pageIndex: 1,
      row: 2,
      col: 3,
      cellImageDataUrl: 'data:excluded-あ-1',
    });
    expect(r.glyphs).toEqual([item.glyph]);
  });

  it('同じ字の既存グリフ（ベース）は戻した方で置き換える', () => {
    const item = makeExcluded('あ');
    const old = makeGlyph('あ');
    const other = makeGlyph('い');
    const r = restoreUnusedExcluded(
      [makeStatus('あ', 'found'), makeStatus('い', 'found')],
      [old, other],
      item,
    );
    expect(r.glyphs).toHaveLength(2);
    expect(r.glyphs).toContain(other);
    expect(r.glyphs).toContain(item.glyph);
    expect(r.glyphs).not.toContain(old);
  });

  it('同じ字の alt グリフも消す（戻した方が唯一のグリフになる）', () => {
    const item = makeExcluded('あ');
    const r = restoreUnusedExcluded(
      [makeStatus('あ', 'found')],
      [makeGlyph('あ'), makeGlyph('あ', 1), makeGlyph('あ', 2), makeGlyph('い', 1)],
      item,
    );
    expect(r.glyphs.map((g) => g.name).sort()).toEqual(['uni3042', 'uni3044.alt1']);
    expect(r.glyphs.find((g) => g.name === 'uni3042')).toBe(item.glyph);
  });

  it('他の字のステータス・グリフには触らない', () => {
    const item = makeExcluded('う');
    const statuses = [
      makeStatus('あ', 'found'),
      makeStatus('う', 'empty'),
      makeStatus('い', 'imported'),
    ];
    const r = restoreUnusedExcluded(statuses, [makeGlyph('あ')], item);
    expect(r.statuses.map((s) => [s.char, s.status])).toEqual([
      ['あ', 'found'],
      ['う', 'found'],
      ['い', 'imported'],
    ]);
    expect(r.glyphs.map((g) => g.name)).toEqual(['uni3042', 'uni3046']);
  });

  it('元のステータスが無ければ末尾に足す', () => {
    const item = makeExcluded('あ');
    const r = restoreUnusedExcluded([makeStatus('い', 'found')], [], item);
    expect(r.statuses.map((s) => s.char)).toEqual(['い', 'あ']);
  });

  it('入力の配列を破壊しない', () => {
    const statuses = [makeStatus('あ', 'empty')];
    const glyphs = [makeGlyph('あ')];
    restoreUnusedExcluded(statuses, glyphs, makeExcluded('あ'));
    expect(statuses[0].status).toBe('empty');
    expect(glyphs).toHaveLength(1);
  });
});

describe('mergeUnusedExcluded', () => {
  it('新しいスキャンで採用された字の除外は消える（後ページ採用が除外を消す）', () => {
    const prev = [makeExcluded('あ'), makeExcluded('い')];
    const r = mergeUnusedExcluded(prev, [makeStatus('あ', 'found')], []);
    expect(r.map((x) => x.char)).toEqual(['い']);
  });

  it('新たに除外された字は前の情報を置き換える（後勝ち）', () => {
    const prev = [makeExcluded('あ', 1, 0)];
    const next = [makeExcluded('あ', 2, 1)];
    const r = mergeUnusedExcluded(prev, [makeStatus('あ', 'empty')], next);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ pageIndex: 2, cellIndex: 1 });
  });

  it('新しいスキャンで字なし（empty）でも、前の除外は残る', () => {
    const prev = [makeExcluded('あ')];
    const r = mergeUnusedExcluded(prev, [makeStatus('あ', 'empty')], []);
    expect(r).toHaveLength(1);
    expect(r[0].pageIndex).toBe(1);
  });

  it('無関係な字の除外は残り、新しい除外が末尾に加わる', () => {
    const prev = [makeExcluded('あ')];
    const next = [makeExcluded('う', 2)];
    const r = mergeUnusedExcluded(prev, [makeStatus('う', 'empty')], next);
    expect(r.map((x) => x.char)).toEqual(['あ', 'う']);
  });

  it('imported の字は採用扱いにならず、前の除外を消さない', () => {
    const prev = [makeExcluded('あ')];
    const r = mergeUnusedExcluded(prev, [makeStatus('あ', 'imported')], []);
    expect(r).toHaveLength(1);
  });
});

describe('computeMissingChars', () => {
  it('未検出（empty）と書き直しに仕分けた字を返し、found / imported は返さない', () => {
    const statuses = [
      makeStatus('あ', 'found'),
      makeStatus('い', 'empty'),
      makeStatus('う', 'imported'),
      makeStatus('え', 'found'),
    ];
    expect(computeMissingChars(statuses, new Set(['え']), [])).toEqual(['い', 'え']);
  });

  it('「使わない」で除外した字（一覧にある字）は書き直しに数えない', () => {
    const statuses = [makeStatus('あ', 'empty'), makeStatus('い', 'empty')];
    expect(computeMissingChars(statuses, new Set(), [makeExcluded('あ')])).toEqual(['い']);
  });

  it('除外した字を書き直しに仕分けても数えない（戻すまで一覧が優先）', () => {
    const statuses = [makeStatus('あ', 'empty')];
    expect(computeMissingChars(statuses, new Set(['あ']), [makeExcluded('あ')])).toEqual([]);
  });
});
