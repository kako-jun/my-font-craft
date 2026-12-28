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

describe('layout: 単一定義 layout.json と一致する (#147)', () => {
  // 幾何定数の正本は src/lib/template/layout.json の1つだけ。
  // TS (layout.ts) は JSON を読み、Rust (cli/src/layout.rs) は build.rs が
  // 同じ JSON から定数を生成する。ここでは TS 側の値が正本と一致することと、
  // どちらのコードにも数値リテラルが戻っていない（二重管理の再発）ことを固定する。
  const def = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../src/lib/template/layout.json'), 'utf8'),
  ) as Record<string, any>;
  const same: Record<string, number> = {
    PAGE_WIDTH: def.page.width,
    PAGE_HEIGHT: def.page.height,
    MARGIN: def.page.margin,
    HEADER_HEIGHT: def.headerHeight,
    BODY_START_X: def.bodyStart.x,
    BODY_START_Y: def.bodyStart.y,
    COLS: def.grid.cols,
    ROWS: def.grid.rows,
    COL_WIDTH: def.grid.colWidth,
    ROW_HEIGHT: def.grid.rowHeight,
    CELL_SIZE: def.cell.size,
    UNUSED_HEIGHT: def.cell.unusedHeight,
    CELL_GAP: def.cell.gap,
    SAMPLE_WIDTH: def.cell.sampleWidth,
    FRAME_LINE_WIDTH: def.frameLineWidth,
    CELL_CROP_MARGIN: def.cellCropMargin,
    UNITS_PER_EM: def.em.unitsPerEm,
    EMBOX_BOTTOM_Y: def.em.emboxBottomY,
    TICK_LENGTH: def.tick.length,
    TICK_LINE_WIDTH: def.tick.lineWidth,
    QR_X: def.qr.x,
    QR_Y: def.qr.y,
    QR_SIZE: def.qr.size,
    GRAY_BAR_STEPS: def.grayBar.steps,
    GRAY_BAR_STEP_SIZE: def.grayBar.stepSize,
    GRAY_BAR_LEFT_X: def.grayBar.leftX,
    GRAY_BAR_RIGHT_X: def.grayBar.rightX,
    GRAY_BAR_TOP_Y: def.grayBar.topY,
    GRAY_BAR_BOTTOM_Y: def.grayBar.bottomY,
    MARKER_SIZE: def.marker.size,
    CENTER_MARKER_X: def.centerMarker.x,
    CENTER_MARKER_Y: def.centerMarker.y,
    CENTER_MARKER_SIZE: def.centerMarker.size,
    SKIPPED_ROW: def.skippedCell.row,
    SKIPPED_COL: def.skippedCell.col,
  };
  for (const [name, jsonValue] of Object.entries(same)) {
    it(`${name} は layout.json の値と一致する`, () => {
      expect((L as Record<string, unknown>)[name]).toBe(jsonValue);
    });
  }

  it('マーカー定義が layout.json と一致する', () => {
    for (const key of ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const) {
      expect(L.MARKERS[key]).toEqual(def.marker[key]);
    }
  });

  it('LAYOUT_ID は layout.json の id（テンプレ v4）', () => {
    expect(L.LAYOUT_ID).toBe(def.id);
    expect(L.LAYOUT_ID).toBe('v4');
  });

  it('layout.ts / layout.rs に共有定数の数値リテラルが残っていない', () => {
    const ts = fs.readFileSync(
      path.join(__dirname, '../../src/lib/template/layout.ts'),
      'utf8',
    );
    const rust = fs.readFileSync(path.join(__dirname, '../../cli/src/layout.rs'), 'utf8');
    for (const name of Object.keys(same)) {
      expect(ts, `layout.ts に ${name} のリテラル定義がある`).not.toMatch(
        new RegExp(`export const ${name} = -?[0-9]`),
      );
      expect(rust, `layout.rs に ${name} のリテラル定義がある`).not.toMatch(
        new RegExp(`pub const ${name}: (?:f64|usize) = -?[0-9]`),
      );
    }
  });

  it('ベースライン目盛りの高さは layout.json の値から導く関係式と一致する', () => {
    const offset =
      (-def.em.emboxBottomY * (def.cell.size - def.frameLineWidth)) / def.em.unitsPerEm;
    expect(L.BASELINE_TICK_OFFSET).toBeCloseTo(offset, 12);
    const rust = fs.readFileSync(path.join(__dirname, '../../cli/src/layout.rs'), 'utf8');
    expect(rust).toMatch(
      /BASELINE_TICK_OFFSET_MM: f64 = -EMBOX_BOTTOM_Y \* GLYPH_BOX_SIZE \/ UNITS_PER_EM;/,
    );
  });
});
