// テンプレートレイアウト定数（mm単位）
// 1mm = 2.83465pt (72dpi / 25.4mm)
const MM_TO_PT = 72 / 25.4;

export function mm(value: number): number {
  return value * MM_TO_PT;
}

// 用紙
export const PAGE_WIDTH = 210; // A4
export const PAGE_HEIGHT = 297;
export const MARGIN = 10;

// ヘッダー
export const HEADER_HEIGHT = 7; // タイトル行のみ

// 本文領域
export const BODY_START_X = MARGIN;
export const BODY_START_Y = 28; // マーカー下端(11mm)よりも下、ヘッダー領域の下に配置

// グリッド
export const COLS = 4;
export const ROWS = 12;
export const COL_WIDTH = 47;
export const ROW_HEIGHT = 20;

// マス
export const CELL_SIZE = 15;
/** 「使わない」欄の高さ（マスの外枠の直下に隣接する黒枠） */
export const UNUSED_HEIGHT = 3;
export const CELL_GAP = 2;
export const SAMPLE_WIDTH = 10;

// テンプレ v4（#142）: 完全モノクロ・黒枠のみ。黒枠の内側にはガイドを置かない。
/** 黒枠の線幅（mm）。公称の枠位置を中心に引く。太くして切り出しの吸着を安定させる */
export const FRAME_LINE_WIDTH = 0.4;
/** 黒枠の内側の一辺（mm）= グリフとみなす領域。線の内縁同士の距離 */
export const GLYPH_BOX_SIZE = CELL_SIZE - FRAME_LINE_WIDTH;

// セル→em 固定変換（正本: cli/src/layout.rs）。黒枠の内側（GLYPH_BOX_SIZE）= em-square
// （1000 units）で、枠の内側下端が em Y=-120（ideographic embox 慣例）に写る。
export const UNITS_PER_EM = 1000;
export const EMBOX_BOTTOM_Y = -120;

// セル切り出し（正本: cli/src/layout.rs）。公称のマス位置からこの幅だけ内側を、枠に吸着して crop する（#143）。
// 結果の em 範囲（プレビューの viewBox）を TS 側で再計算するために持つ
export const CELL_CROP_MARGIN = 0.4;
export const CELL_CROP_SIZE = CELL_SIZE - CELL_CROP_MARGIN * 2;

// 英数字用の目盛り（黒枠の外側）。ベースライン（em Y=0）は枠の内側下端から
// 120 / (1000 / GLYPH_BOX_SIZE) = 1.752mm 上。枠の左外に短い横線で示す。
// センター（em X=500）は枠の中央、枠の上外に短い縦線で示す。
export const BASELINE_TICK_OFFSET = (-EMBOX_BOTTOM_Y * GLYPH_BOX_SIZE) / UNITS_PER_EM;
/** 目盛りの長さ（mm）。マス間の隙間（CELL_GAP=2mm、枠線を除いて1.6mm）に収まる長さ */
export const TICK_LENGTH = 1.0;
/** 目盛りの線幅（mm） */
export const TICK_LINE_WIDTH = 0.25;

// QRコード（本文領域下、左下付近）
// 本文最終行の「使わない」欄下端: y=266、bottomマーカー: y=287〜295
// QR下端(267+15=282)はbottomマーカー(y=287)より上で干渉なし
export const QR_X = 20;
export const QR_Y = 267;
export const QR_SIZE = 15;

// 左右縦グレースケールバー
export const GRAY_BAR_STEPS = 10;
export const GRAY_BAR_STEP_SIZE = 5; // 各ステップ 5mm幅

// 左バー: ページ左端の余白内（マーカーより外側）
export const GRAY_BAR_LEFT_X = 2;
export const GRAY_BAR_TOP_Y = 28; // BODY_START_Y に合わせる（マーカー下端から17mm）
export const GRAY_BAR_BOTTOM_Y = 272; // 本文領域下端付近（bottomマーカーy=287よりも上）

// 右バー: ページ右端の余白内
export const GRAY_BAR_RIGHT_X = 203; // 203 + 5 = 208, ページ幅210内

// 四隅マーカー（#33 新マーカー位置: ページ端に近い配置で外挿誤差を最小化）
export const MARKER_SIZE = 8;
export const MARKERS = {
  topLeft: { x: 3, y: 3, filled: true },
  topRight: { x: 201, y: 3, filled: false },
  // 下側マーカーは用紙端に近すぎると印刷時に見切れるため、
  // マーカー下端(y+8mm)が用紙下端(297mm)より約2mm上に来る位置にする
  bottomLeft: { x: 3, y: 286.915, filled: false },
  bottomRight: { x: 201, y: 286.915, filled: false },
} as const;

// 中心マーカー（4隅マーカー矩形の幾何学的中心に配置）
// 4隅マーカー中心の幾何学的中心 = (106, 150) に合わせる
export const CENTER_MARKER_X = 103; // 106 - SIZE/2
export const CENTER_MARKER_Y = 147; // 150 - SIZE/2
export const CENTER_MARKER_SIZE = 6;

// スキップセル（中心マーカーが占有）
export const SKIPPED_ROW = 6;
export const SKIPPED_COL = 2;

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
