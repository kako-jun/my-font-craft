/**
 * processImages の「使わない」印まわり（#142）。
 * WASM（loader）をモックし、セル判定の結果（adopted / excluded_by_unused / is_empty）から
 * 採用グリフ・除外一覧・グリフ状態が観点表どおりに組み立てられることを固定する。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const wasmMock = vi.hoisted(() => ({
  results: [] as unknown[],
}));

vi.mock('../../src/lib/wasm/loader', () => ({
  processImageWasm: vi.fn(async () => {
    const next = wasmMock.results.shift();
    if (!next) throw new Error('モックの結果が尽きた');
    return next;
  }),
  cellToDataUrl: () => 'data:image/png;base64,raster',
  pathsToSvgDataUrl: () => 'data:image/svg+xml;base64,svg',
  getWasmBuildInfo: () => null,
}));

import { processImages } from '../../src/lib/scanner/processor';
import type { GlyphStatus, ProcessMessage } from '../../src/lib/scanner/processor';

const PATH = [
  [
    { type: 'M', x: 100, y: 100 },
    { type: 'L', x: 500, y: 100 },
    { type: 'L', x: 500, y: 500 },
    { type: 'Z', x: 100, y: 100 },
  ],
];

interface CellOpts {
  row?: number;
  col?: number;
  charIndex?: number;
  cellIndex: 0 | 1;
  adopted?: boolean;
  empty?: boolean;
  excluded?: boolean;
  paths?: unknown[];
}

function cell(o: CellOpts) {
  const adopted = o.adopted ?? false;
  const excluded = o.excluded ?? false;
  return {
    row: o.row ?? 0,
    col: o.col ?? 0,
    char_index: o.charIndex ?? 0,
    is_empty: o.empty ?? false,
    adopted,
    excluded_by_unused: excluded,
    cell_index: o.cellIndex,
    image_data: [],
    width: 0,
    height: 0,
    // 採用セルと除外セルにだけパスが入る（Rust 側の仕様）
    paths: o.paths ?? (adopted || excluded ? PATH : []),
    quality: { needs_review: false },
  };
}

function page(pageNumber: number, cells: ReturnType<typeof cell>[], extra: object = {}) {
  return {
    page_number: pageNumber,
    total_pages: 2,
    char_selection: null,
    qr_chars: ['あ', 'い', 'う'],
    cells,
    corrected_image: [],
    corrected_width: 0,
    corrected_height: 0,
    ...extra,
  };
}

async function run(pages: unknown[]) {
  wasmMock.results.push(...pages);
  const files = pages.map(
    (_, i) => new File([new Uint8Array([1])], `p${i}.png`, { type: 'image/png' }),
  );
  const statuses: GlyphStatus[] = [];
  const messages: ProcessMessage[] = [];
  const result = await processImages(files, {
    onPageStart: () => {},
    onMessage: (m) => messages.push(m),
    onGlyphStatus: (s) => statuses.push(s),
  });
  return { result, statuses, messages };
}

beforeEach(() => {
  wasmMock.results.length = 0;
});

describe('processImages: 「使わない」印の除外一覧 (#142)', () => {
  it('字あり・欄に書き込みあり（候補0）→ 採用なし・除外一覧に載る・状態は empty', async () => {
    const { result, statuses } = await run([
      page(1, [cell({ cellIndex: 0, excluded: true }), cell({ cellIndex: 1, empty: true })]),
    ]);
    expect(result.glyphs).toHaveLength(0);
    expect(result.unusedExcluded).toHaveLength(1);
    const item = result.unusedExcluded[0];
    expect(item).toMatchObject({ char: 'あ', unicode: 0x3042, cellIndex: 0, pageIndex: 1 });
    // 戻したときにそのままフォントへ入れられるグリフ
    expect(item.glyph).toMatchObject({ name: 'uni3042', unicode: 0x3042, advanceWidth: 1000 });
    expect(item.glyph.paths).toHaveLength(1);
    expect(statuses.map((s) => [s.char, s.status])).toEqual([['あ', 'empty']]);
  });

  it('欄に印があるマスだけのスキャン → 採用0字（グリフ0・全字が除外一覧）', async () => {
    const cells = [0, 1, 2].map((i) =>
      cell({ row: 0, col: i, charIndex: i, cellIndex: 0, excluded: true }),
    );
    const { result, statuses } = await run([page(1, cells)]);
    expect(result.glyphs).toHaveLength(0);
    expect(result.unusedExcluded.map((u) => u.char).sort()).toEqual(['あ', 'い', 'う']);
    expect(statuses.every((s) => s.status === 'empty')).toBe(true);
  });

  it('字なし・欄に印あり → 候補なし。除外一覧にも載せない', async () => {
    // Rust は excluded_by_unused=false（is_empty=true）で返す
    const { result, statuses } = await run([
      page(1, [cell({ cellIndex: 0, empty: true }), cell({ cellIndex: 1, empty: true })]),
    ]);
    expect(result.glyphs).toHaveLength(0);
    expect(result.unusedExcluded).toHaveLength(0);
    expect(statuses[0].status).toBe('empty');
  });

  it('除外セルのパスが空なら一覧に載せない（戻しても空グリフになるため）', async () => {
    const { result } = await run([page(1, [cell({ cellIndex: 0, excluded: true, paths: [] })])]);
    expect(result.unusedExcluded).toHaveLength(0);
  });

  it('両方のマスが除外なら右（I1・後書き）を一覧に残す', async () => {
    const { result } = await run([
      page(1, [cell({ cellIndex: 0, excluded: true }), cell({ cellIndex: 1, excluded: true })]),
    ]);
    expect(result.unusedExcluded).toHaveLength(1);
    expect(result.unusedExcluded[0].cellIndex).toBe(1);
  });

  it('候補1つ（左採用・右が使わない）→ 左はフォントへ。採用済みなので除外一覧には載せない', async () => {
    const { result, statuses } = await run([
      page(1, [cell({ cellIndex: 0, adopted: true }), cell({ cellIndex: 1, excluded: true })]),
    ]);
    expect(result.glyphs.map((g) => g.name)).toEqual(['uni3042']);
    expect(result.unusedExcluded).toHaveLength(0);
    expect(statuses[0].status).toBe('found');
  });

  it('候補1つ（右採用・左が使わない）→ 右はフォントへ。除外一覧には載せない', async () => {
    const { result } = await run([
      page(1, [cell({ cellIndex: 0, excluded: true }), cell({ cellIndex: 1, adopted: true })]),
    ]);
    expect(result.glyphs.map((g) => g.name)).toEqual(['uni3042']);
    expect(result.unusedExcluded).toHaveLength(0);
  });

  it('前のページで採用済みの字が、後のページで両方除外されても一覧に載せない', async () => {
    const { result } = await run([
      page(1, [cell({ cellIndex: 0, adopted: true })]),
      page(2, [cell({ cellIndex: 0, excluded: true })]),
    ]);
    expect(result.glyphs.map((g) => g.name)).toEqual(['uni3042']);
    expect(result.unusedExcluded).toHaveLength(0);
  });

  it('後のページで同じ字が採用されたら、前のページの除外は消える（後勝ち）', async () => {
    const { result } = await run([
      page(1, [cell({ cellIndex: 0, excluded: true })]),
      page(2, [cell({ cellIndex: 1, adopted: true })]),
    ]);
    expect(result.unusedExcluded).toHaveLength(0);
    expect(result.glyphs.map((g) => g.name)).toEqual(['uni3042']);
  });

  it('後のページで同じ字が両方除外されたら、新しい除外で置き換える', async () => {
    const { result } = await run([
      page(1, [cell({ cellIndex: 0, excluded: true })]),
      page(2, [cell({ cellIndex: 1, excluded: true })]),
    ]);
    expect(result.unusedExcluded).toHaveLength(1);
    expect(result.unusedExcluded[0]).toMatchObject({ pageIndex: 2, cellIndex: 1 });
  });

  it('後のページで同じ字が字なしなら、前のページの除外は残る', async () => {
    const { result } = await run([
      page(1, [cell({ cellIndex: 0, excluded: true })]),
      page(2, [cell({ cellIndex: 0, empty: true })]),
    ]);
    expect(result.unusedExcluded).toHaveLength(1);
    expect(result.unusedExcluded[0].pageIndex).toBe(1);
  });
});

describe('processImages: 旧テンプレのフィールド (#142)', () => {
  it('cyan_sample_detected=false（旧 wasm の出力）が来てもシアン警告を出さない', async () => {
    const { messages } = await run([
      page(1, [cell({ cellIndex: 0, adopted: true })], { cyan_sample_detected: false }),
    ]);
    expect(messages.filter((m) => m.type === 'warning')).toEqual([]);
    expect(messages.some((m) => m.text.includes('シアン'))).toBe(false);
  });
});
