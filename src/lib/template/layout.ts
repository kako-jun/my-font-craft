// テンプレートレイアウト定数（mm単位）
// 正本は layout.json（Issue #147）: TS の生成側と Rust の読み取り側
// （cli/ の build.rs が同じ JSON から定数を生成する）が同じ定義から値を得る。
// 幾何の数値を変えるときは layout.json だけを直すこと。ここに数値リテラルを
// 戻すと Rust 側と再び二重管理になる。
// Node（tsx / playwright）でも読めるよう import attribute を付ける
import def from './layout.json' with { type: 'json' };

// 1mm = 2.83465pt (72dpi / 25.4mm)
const MM_TO_PT = 72 / 25.4;

export function mm(value: number): number {
  return value * MM_TO_PT;
}

/** レイアウト識別子。QR ペイロードの `layout` に入り、読み取り側が照合する */
export const LAYOUT_ID: string = def.id;

// 用紙
export const PAGE_WIDTH = def.page.width; // A4
export const PAGE_HEIGHT = def.page.height;
export const MARGIN = def.page.margin;

// ヘッダー
export const HEADER_HEIGHT = def.headerHeight; // タイトル行のみ

// 本文領域
export const BODY_START_X = def.bodyStart.x;
export const BODY_START_Y = def.bodyStart.y; // マーカー下端(11mm)よりも下、ヘッダー領域の下に配置

// グリッド
export const COLS = def.grid.cols;
export const ROWS = def.grid.rows;
export const COL_WIDTH = def.grid.colWidth;
export const ROW_HEIGHT = def.grid.rowHeight;

// マス
export const CELL_SIZE = def.cell.size;
/** 「使わない」欄の高さ（マスの外枠の直下に隣接する黒枠） */
export const UNUSED_HEIGHT = def.cell.unusedHeight;
export const CELL_GAP = def.cell.gap;
export const SAMPLE_WIDTH = def.cell.sampleWidth;

// テンプレ v4（#142）: 完全モノクロ・黒枠のみ。黒枠の内側にはガイドを置かない。
/** 黒枠の線幅（mm）。公称の枠位置を中心に引く。太くして切り出しの吸着を安定させる */
export const FRAME_LINE_WIDTH = def.frameLineWidth;
/** 黒枠の内側の一辺（mm）= グリフとみなす領域。線の内縁同士の距離 */
export const GLYPH_BOX_SIZE = CELL_SIZE - FRAME_LINE_WIDTH;

// セル→em 固定変換（em の値は layout.json が正本。変換式は cli/src/layout.rs と共有）。
// 黒枠の内側（GLYPH_BOX_SIZE）= em-square（1000 units）で、枠の内側下端が
// em Y=-120（ideographic embox 慣例）に写る。
export const UNITS_PER_EM = def.em.unitsPerEm;
export const EMBOX_BOTTOM_Y = def.em.emboxBottomY;

// セル切り出し（マージンの値は layout.json が正本）。公称のマス位置からこの幅だけ内側を、枠に吸着して crop する（#143）。
// 結果の em 範囲（プレビューの viewBox）を TS 側で再計算するために持つ
export const CELL_CROP_MARGIN = def.cellCropMargin;
export const CELL_CROP_SIZE = CELL_SIZE - CELL_CROP_MARGIN * 2;

// 英数字用の目盛り（黒枠の外側）。ベースライン（em Y=0）は枠の内側下端から
// 120 / (1000 / GLYPH_BOX_SIZE) = 1.752mm 上。枠の左外に短い横線で示す。
// センター（em X=500）は枠の中央、枠の上外に短い縦線で示す。
export const BASELINE_TICK_OFFSET = (-EMBOX_BOTTOM_Y * GLYPH_BOX_SIZE) / UNITS_PER_EM;
/** 目盛りの長さ（mm）。マス間の隙間（CELL_GAP=2mm、枠線を除いて1.6mm）に収まる長さ */
export const TICK_LENGTH = def.tick.length;
/** 目盛りの線幅（mm） */
export const TICK_LINE_WIDTH = def.tick.lineWidth;

// QRコード（本文領域下、左下付近）
// 本文最終行の「使わない」欄下端: y=266、bottomマーカー: y=287〜295
// QR下端(267+15=282)はbottomマーカー(y=287)より上で干渉なし
export const QR_X = def.qr.x;
export const QR_Y = def.qr.y;
export const QR_SIZE = def.qr.size;

// 左右縦グレースケールバー
export const GRAY_BAR_STEPS = def.grayBar.steps;
export const GRAY_BAR_STEP_SIZE = def.grayBar.stepSize; // 各ステップ 5mm幅

// 左バー: ページ左端の余白内（マーカーより外側）
export const GRAY_BAR_LEFT_X = def.grayBar.leftX;
export const GRAY_BAR_TOP_Y = def.grayBar.topY; // BODY_START_Y に合わせる（マーカー下端から17mm）
export const GRAY_BAR_BOTTOM_Y = def.grayBar.bottomY; // 本文領域下端付近（bottomマーカーy=287よりも上）

// 右バー: ページ右端の余白内
export const GRAY_BAR_RIGHT_X = def.grayBar.rightX; // 203 + 5 = 208, ページ幅210内

// 四隅マーカー（#33 新マーカー位置: ページ端に近い配置で外挿誤差を最小化）
// 下側マーカーは用紙端に近すぎると印刷時に見切れるため、
// マーカー下端(y+8mm)が用紙下端(297mm)より約2mm上に来る位置にする
export const MARKER_SIZE = def.marker.size;
export const MARKERS = {
  topLeft: { x: def.marker.topLeft.x, y: def.marker.topLeft.y, filled: def.marker.topLeft.filled },
  topRight: {
    x: def.marker.topRight.x,
    y: def.marker.topRight.y,
    filled: def.marker.topRight.filled,
  },
  bottomLeft: {
    x: def.marker.bottomLeft.x,
    y: def.marker.bottomLeft.y,
    filled: def.marker.bottomLeft.filled,
  },
  bottomRight: {
    x: def.marker.bottomRight.x,
    y: def.marker.bottomRight.y,
    filled: def.marker.bottomRight.filled,
  },
} as const;

// 中心マーカー（4隅マーカー矩形の幾何学的中心に配置）
// 4隅マーカー中心の幾何学的中心 = (106, 150) に合わせる
export const CENTER_MARKER_X = def.centerMarker.x; // 106 - SIZE/2
export const CENTER_MARKER_Y = def.centerMarker.y; // 150 - SIZE/2
export const CENTER_MARKER_SIZE = def.centerMarker.size;

// スキップセル（中心マーカーが占有）
export const SKIPPED_ROW = def.skippedCell.row;
export const SKIPPED_COL = def.skippedCell.col;

export function isSkippedCell(row: number, col: number): boolean {
  return row === SKIPPED_ROW && col === SKIPPED_COL;
}

/** グリッド上の (row, col) を文字インデックス（0〜46）に変換。スキップセルなら null */
export function gridToCharIndex(row: number, col: number): number | null {
  if (isSkippedCell(row, col)) {
    return null;
  }
  const linear = row * COLS + col;
  const skipLinear = SKIPPED_ROW * COLS + SKIPPED_COL;
  return linear < skipLinear ? linear : linear - 1;
}

// 1文字セルの配置座標を計算
export function getCellPosition(row: number, col: number, cellIndex: number) {
  const x =
    BODY_START_X + col * COL_WIDTH + SAMPLE_WIDTH + CELL_GAP + cellIndex * (CELL_SIZE + CELL_GAP);
  const y = BODY_START_Y + row * ROW_HEIGHT;
  return { x, y };
}

// 見本文字の位置
export function getSamplePosition(row: number, col: number) {
  const x = BODY_START_X + col * COL_WIDTH;
  const y = BODY_START_Y + row * ROW_HEIGHT;
  return { x, y };
}
