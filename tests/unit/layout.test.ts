import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as L from '../../src/lib/template/layout';
import {
  COLS,
  ROWS,
  SKIPPED_ROW,
  SKIPPED_COL,
  CENTER_MARKER_X,
  CENTER_MARKER_Y,
  CENTER_MARKER_SIZE,
  CELL_SIZE,
  FRAME_LINE_WIDTH,
  GLYPH_BOX_SIZE,
  UNITS_PER_EM,
  EMBOX_BOTTOM_Y,
  BASELINE_TICK_OFFSET,
  TICK_LENGTH,
  CELL_GAP,
  isSkippedCell,
  gridToCharIndex,
} from '../../src/lib/template/layout';
import { CHARS_PER_PAGE } from '../../src/data/characters';

describe('layout: template v4 constants (#142)', () => {
  it('黒枠の内側 GLYPH_BOX_SIZE は 枠の外形 CELL_SIZE から線幅を引いた値', () => {
    expect(GLYPH_BOX_SIZE).toBeCloseTo(CELL_SIZE - FRAME_LINE_WIDTH, 12);
    expect(GLYPH_BOX_SIZE).toBeCloseTo(14.6, 12);
  });

  it('BASELINE_TICK_OFFSET は em マップの関係式 120 / (1000 / GLYPH_BOX_SIZE) と一致する', () => {
    // セル→em 固定変換: 黒枠の内側(GLYPH_BOX_SIZE mm) = em-square(1000 units)、
    // 枠の内側下端 = em Y -120（EMBOX_BOTTOM_Y、Rust 正本: cli/src/layout.rs）。
    // ベースライン（em Y=0）は枠の内側下端の 120 units 上 = 120 / (1000/GLYPH_BOX_SIZE) mm。
    // Rust 側の同関係式は vectorizer.rs の baseline_tick_maps_to_em_zero で固定
    expect(BASELINE_TICK_OFFSET).toBeCloseTo(-EMBOX_BOTTOM_Y / (UNITS_PER_EM / GLYPH_BOX_SIZE), 12);
    expect(BASELINE_TICK_OFFSET).toBeCloseTo(1.752, 9);
  });

  it('目盛りはマス間の隙間（枠線を除く）に収まる', () => {
    expect(TICK_LENGTH).toBeLessThan(CELL_GAP - FRAME_LINE_WIDTH);
  });
});

describe('layout: center marker constants', () => {
  it('center marker is at (103, 147) with size 6', () => {
    expect(CENTER_MARKER_X).toBe(103);
    expect(CENTER_MARKER_Y).toBe(147);
    expect(CENTER_MARKER_SIZE).toBe(6);
  });

  it('center marker center is at (106, 150)', () => {
    expect(CENTER_MARKER_X + CENTER_MARKER_SIZE / 2).toBe(106);
    expect(CENTER_MARKER_Y + CENTER_MARKER_SIZE / 2).toBe(150);
  });
});

describe('layout: skipped cell', () => {
  it('CHARS_PER_PAGE is 47', () => {
    expect(CHARS_PER_PAGE).toBe(47);
    expect(CHARS_PER_PAGE).toBe(COLS * ROWS - 1);
  });

  it('isSkippedCell returns true only for (SKIPPED_ROW, SKIPPED_COL)', () => {
    expect(isSkippedCell(SKIPPED_ROW, SKIPPED_COL)).toBe(true);
    expect(isSkippedCell(0, 0)).toBe(false);
    expect(isSkippedCell(SKIPPED_ROW, 0)).toBe(false);
    expect(isSkippedCell(0, SKIPPED_COL)).toBe(false);
  });

  it('gridToCharIndex returns null for skipped cell', () => {
    expect(gridToCharIndex(SKIPPED_ROW, SKIPPED_COL)).toBeNull();
  });

  it('gridToCharIndex covers exactly 47 indices', () => {
    const indices: number[] = [];
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const idx = gridToCharIndex(row, col);
        if (idx !== null) {
          indices.push(idx);
        }
      }
    }
    expect(indices.length).toBe(CHARS_PER_PAGE);
    // All indices should be unique and in range [0, 46]
    const unique = new Set(indices);
    expect(unique.size).toBe(47);
    expect(Math.min(...indices)).toBe(0);
    expect(Math.max(...indices)).toBe(46);
  });

  it('gridToCharIndex is monotonically increasing', () => {
    let prev = -1;
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const idx = gridToCharIndex(row, col);
        if (idx !== null) {
          expect(idx).toBeGreaterThan(prev);
          prev = idx;
        }
      }
    }
  });

  it('indices before skipped cell match linear position', () => {
    // Before the skip, index should equal row * COLS + col
    expect(gridToCharIndex(0, 0)).toBe(0);
    expect(gridToCharIndex(0, 3)).toBe(3);
    expect(gridToCharIndex(6, 1)).toBe(25); // just before skip at (6,2)
  });

  it('indices after skipped cell are shifted by -1', () => {
    // (6, 3) is linear 27, but after skip it should be 26
    expect(gridToCharIndex(6, 3)).toBe(26);
    // Last cell (11, 3) is linear 47, after skip = 46
    expect(gridToCharIndex(11, 3)).toBe(46);
  });
});

describe('layout: TS と Rust の定数が一致する (#142)', () => {
  // 二重管理されている定数（テンプレ描画 = TS、切り出し・em 変換 = Rust）の drift 検知。
  // Rust 側の `pub const NAME: f64 = 数値;`（数値リテラル）を読み、TS 側の値と比べる。
  const rust = fs.readFileSync(path.join(__dirname, '../../cli/src/layout.rs'), 'utf8');
  const rustConst = (name: string): number => {
    const m = rust.match(new RegExp(`pub const ${name}: (?:f64|usize) = (-?[0-9.]+);`));
    expect(m, `cli/src/layout.rs に ${name} が数値リテラルで無い`).not.toBeNull();
    return Number(m![1]);
  };
  const same: Record<string, number> = {
    CELL_SIZE: L.CELL_SIZE,
    UNUSED_HEIGHT: L.UNUSED_HEIGHT,
    CELL_GAP: L.CELL_GAP,
    SAMPLE_WIDTH: L.SAMPLE_WIDTH,
    COL_WIDTH: L.COL_WIDTH,
    ROW_HEIGHT: L.ROW_HEIGHT,
    BODY_START_X: L.BODY_START_X,
    BODY_START_Y: L.BODY_START_Y,
    FRAME_LINE_WIDTH: L.FRAME_LINE_WIDTH,
    CELL_CROP_MARGIN: L.CELL_CROP_MARGIN,
    EMBOX_BOTTOM_Y: L.EMBOX_BOTTOM_Y,
    UNITS_PER_EM: L.UNITS_PER_EM,
    TICK_LENGTH: L.TICK_LENGTH,
    TICK_LINE_WIDTH: L.TICK_LINE_WIDTH,
    COLS: L.COLS,
    ROWS: L.ROWS,
    SKIPPED_ROW: L.SKIPPED_ROW,
    SKIPPED_COL: L.SKIPPED_COL,
  };
  for (const [name, tsValue] of Object.entries(same)) {
    it(`${name} は Rust と同じ値`, () => {
      expect(tsValue).toBe(rustConst(name));
    });
  }

  it('ベースライン目盛りの高さ（TS BASELINE_TICK_OFFSET と Rust BASELINE_TICK_OFFSET_MM）は式が同じ', () => {
    const rustOffset =
      (-rustConst('EMBOX_BOTTOM_Y') * (rustConst('CELL_SIZE') - rustConst('FRAME_LINE_WIDTH'))) /
      rustConst('UNITS_PER_EM');
    expect(L.BASELINE_TICK_OFFSET).toBeCloseTo(rustOffset, 12);
    expect(rust).toMatch(
      /BASELINE_TICK_OFFSET_MM: f64 = -EMBOX_BOTTOM_Y \* GLYPH_BOX_SIZE \/ UNITS_PER_EM;/,
    );
  });
});
