// テンプレートレイアウト定数（mm単位）
// 幾何定数の正本は `src/lib/template/layout.json`（Issue #147）で、TS 側
// （src/lib/template/layout.ts）と共有する。このファイルの共有定数は
// build.rs が JSON から生成した `layout_consts.rs` を include したもの。
// 数値を変えるときは layout.json だけを直すこと（ここにリテラルを戻すと
// TS 側と再び二重管理になる）。

// DPI
pub const DPI: f64 = 300.0;

/// mm → px 変換（300dpi）
pub fn mm_to_px(mm: f64) -> f64 {
    mm * DPI / 25.4
}

#[derive(Debug, Clone, Copy)]
pub struct MarkerDef {
    pub x: f64,
    pub y: f64,
    pub filled: bool,
}

// layout.json から生成される共有定数:
// LAYOUT_ID, PAGE_WIDTH, PAGE_HEIGHT, MARGIN, HEADER_HEIGHT,
// BODY_START_X, BODY_START_Y, COLS, ROWS, COL_WIDTH, ROW_HEIGHT,
// CELL_SIZE, UNUSED_HEIGHT, CELL_GAP, SAMPLE_WIDTH,
// FRAME_LINE_WIDTH, CELL_CROP_MARGIN, UNITS_PER_EM, EMBOX_BOTTOM_Y,
// TICK_LENGTH, TICK_LINE_WIDTH, QR_X, QR_Y, QR_SIZE,
// GRAY_BAR_STEPS, GRAY_BAR_STEP_SIZE, GRAY_BAR_LEFT_X, GRAY_BAR_RIGHT_X,
// GRAY_BAR_TOP_Y, GRAY_BAR_BOTTOM_Y, MARKER_SIZE,
// MARKER_TL, MARKER_TR, MARKER_BL, MARKER_BR,
// CENTER_MARKER_X, CENTER_MARKER_Y, CENTER_MARKER_SIZE,
// SKIPPED_ROW, SKIPPED_COL
include!(concat!(env!("OUT_DIR"), "/layout_consts.rs"));

/// 中心マーカーが1セル分を占有するため 4×12 - 1 = 47
pub const CHARS_PER_PAGE: usize = COLS * ROWS - 1;

// ── テンプレ v4（#142）: 完全モノクロ・黒枠のみ ──

/// 黒枠の内側の一辺（mm）= グリフとみなす領域（線の内縁同士の距離）。
/// 黒枠の内側にはガイド（十字・ベースライン・内枠）を一切置かない
pub const GLYPH_BOX_SIZE: f64 = CELL_SIZE - FRAME_LINE_WIDTH;

// ── セル→em 固定変換（#111 / #142 で黒枠内側基準に更新） ──

/// セル切り出しの一辺（mm）= 14.2mm
/// （CELL_CROP_MARGIN は layout.json 由来。マスの公称位置（枠線の中心）から
/// その幅だけ内側を crop する。枠線の内縁は公称位置の 0.2mm 内側にあるので、
/// crop は枠の内縁から 0.2mm 内側から始まる。セルごとに黒枠の4辺へ吸着して
/// から切り出す（#143、cli/src/frame.rs）ので、ページ全体の補正残差
/// （mid-page で 0.5〜1mm、#34）を見込んだ余裕は要らない。残る余裕は枠線の
/// 滲み・検出の誤差ぶん（約 0.2mm）だけ。cell.rs の extract_cell_image_raw と
/// vectorizer.rs の固定変換で共有する（crop の物理寸法が変換の前提になるため、
/// 二重管理禁止））
pub const CELL_CROP_SIZE: f64 = CELL_SIZE - CELL_CROP_MARGIN * 2.0;

/// ベースライン目盛りの位置: 黒枠の内側下端からの高さ（mm）。
/// この高さが em の y=0（ベースライン）に写る:
/// -EMBOX_BOTTOM_Y / (UNITS_PER_EM / GLYPH_BOX_SIZE) = 120 / (1000 / 14.6) = 1.752mm
/// （関係式は vectorizer.rs のテストで固定）
/// EMBOX_BOTTOM_Y は layout.json 由来: 黒枠の内側下端が写る em Y 座標。
/// CJK フォントの ideographic embox 慣例（1000 upm で embox 下端 = -120）に
/// 合わせる。descender(-200) の内側に収まり、枠の内側上端は -120 + 1000 = 880
/// （ascender 800 の少し上）。根拠の詳細は docs/font-generation.md。
pub const BASELINE_TICK_OFFSET_MM: f64 = -EMBOX_BOTTOM_Y * GLYPH_BOX_SIZE / UNITS_PER_EM;

// ── 「使わない」欄の書き込み判定（#142） ──
// 値はいずれも初期値。正式な実測は #141 の合成ハーネスで行う。
// （読み取り側だけの判定しきい値なので layout.json には入れない）

/// 欄の内側を判定する範囲の内寄せ幅（mm）。公称の欄位置（枠線の中心）から内側へ。
/// 線の半幅 0.2mm + 枠への吸着（#143）後の残差・滲みの余裕 0.3mm。欄の高さ 3mm に対して
/// 判定領域は 14.0 × 2.0mm（吸着の前は余裕 0.5mm で 13.6 × 1.6mm だった）
pub const UNUSED_INNER_MARGIN_MM: f64 = 0.5;

/// 欄の画素を「書き込みあり」とみなす相対濃度の下限。
/// 相対濃度 = (紙の白 - 画素の明るさ) / 紙の白。紙のシワ・影・ムラは 0.1 前後に収まる
/// ことが多く、薄い鉛筆でも 0.3 は超える見込みで、その間の 0.25 を初期値とする
pub const UNUSED_INK_DENSITY_MIN: f64 = 0.25;

/// 「使わない」欄の判定領域に対して、書き込み画素が占める面積比の下限。
/// 0.03 = 判定領域（約 21.8mm²）の約 0.65mm²（直径 0.9mm の点ひとつ分）。
/// 細い線 1 本（幅 0.3mm × 長さ 13mm ≈ 4mm²）は約 18% で十分に超え、
/// 塵・点状ノイズは超えない
pub const UNUSED_INK_AREA_MIN: f64 = 0.03;

/// 四隅マーカー中心座標（mm）
pub fn marker_center(m: &MarkerDef) -> (f64, f64) {
    (m.x + MARKER_SIZE / 2.0, m.y + MARKER_SIZE / 2.0)
}

/// 中心マーカー中心座標（mm）
/// （検証・レンズ歪み検出用、塗りつぶし四角。4隅マーカー中心の幾何学的中心 = (106, 150)）
pub fn center_marker_center() -> (f64, f64) {
    (CENTER_MARKER_X + CENTER_MARKER_SIZE / 2.0, CENTER_MARKER_Y + CENTER_MARKER_SIZE / 2.0)
}

// 画像サイズ（300dpi）
pub fn image_width() -> u32 {
    mm_to_px(PAGE_WIDTH).round() as u32
}

pub fn image_height() -> u32 {
    mm_to_px(PAGE_HEIGHT).round() as u32
}

/// 1文字セルの配置座標を計算（mm）
pub fn get_cell_position(row: usize, col: usize, cell_index: usize) -> (f64, f64) {
    let x = BODY_START_X
        + col as f64 * COL_WIDTH
        + SAMPLE_WIDTH
        + CELL_GAP
        + cell_index as f64 * (CELL_SIZE + CELL_GAP);
    let y = BODY_START_Y + row as f64 * ROW_HEIGHT;
    (x, y)
}

/// 見本文字の位置（mm）
pub fn get_sample_position(row: usize, col: usize) -> (f64, f64) {
    let x = BODY_START_X + col as f64 * COL_WIDTH;
    let y = BODY_START_Y + row as f64 * ROW_HEIGHT;
    (x, y)
}

/// 中心マーカーに占有されたセルかどうかを判定
pub fn is_skipped_cell(row: usize, col: usize) -> bool {
    row == SKIPPED_ROW && col == SKIPPED_COL
}

/// グリッド上の (row, col) を文字インデックス（0〜46）に変換
/// スキップセルの場合は None を返す
pub fn grid_to_char_index(row: usize, col: usize) -> Option<usize> {
    if is_skipped_cell(row, col) {
        return None;
    }
    let linear = row * COLS + col;
    let skip_linear = SKIPPED_ROW * COLS + SKIPPED_COL;
    if linear < skip_linear {
        Some(linear)
    } else {
        Some(linear - 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TS版の計算式:
    ///   x = 10 + col*47 + 10 + 2 + cell_index*(15+2)
    ///   y = 28 + row*20
    fn ts_get_cell_position(row: usize, col: usize, cell_index: usize) -> (f64, f64) {
        let x = 10.0 + col as f64 * 47.0 + 10.0 + 2.0 + cell_index as f64 * (15.0 + 2.0);
        let y = 28.0 + row as f64 * 20.0;
        (x, y)
    }

    #[test]
    fn cell_position_row0_col0_i0() {
        let (x, y) = get_cell_position(0, 0, 0);
        let (ex, ey) = ts_get_cell_position(0, 0, 0);
        assert!((x - ex).abs() < 1e-9, "x: got={x}, expected={ex}");
        assert!((y - ey).abs() < 1e-9, "y: got={y}, expected={ey}");
    }

    #[test]
    fn cell_position_row0_col0_i1() {
        let (x, y) = get_cell_position(0, 0, 1);
        let (ex, ey) = ts_get_cell_position(0, 0, 1);
        assert!((x - ex).abs() < 1e-9, "x: got={x}, expected={ex}");
        assert!((y - ey).abs() < 1e-9, "y: got={y}, expected={ey}");
    }

    #[test]
    fn cell_position_row3_col2_i0() {
        let (x, y) = get_cell_position(3, 2, 0);
        let (ex, ey) = ts_get_cell_position(3, 2, 0);
        assert!((x - ex).abs() < 1e-9, "x: got={x}, expected={ex}");
        assert!((y - ey).abs() < 1e-9, "y: got={y}, expected={ey}");
    }

    #[test]
    fn cell_position_row11_col3_i1() {
        let (x, y) = get_cell_position(11, 3, 1);
        let (ex, ey) = ts_get_cell_position(11, 3, 1);
        assert!((x - ex).abs() < 1e-9, "x: got={x}, expected={ex}");
        assert!((y - ey).abs() < 1e-9, "y: got={y}, expected={ey}");
    }

    #[test]
    fn cell_position_all_chars() {
        // 全セル×2マスがTS版と一致することを確認（スキップセル含む）
        for row in 0..ROWS {
            for col in 0..COLS {
                for ci in 0..2 {
                    let (x, y) = get_cell_position(row, col, ci);
                    let (ex, ey) = ts_get_cell_position(row, col, ci);
                    assert!(
                        (x - ex).abs() < 1e-9 && (y - ey).abs() < 1e-9,
                        "mismatch at row={row}, col={col}, ci={ci}: ({x},{y}) vs ({ex},{ey})"
                    );
                }
            }
        }
    }

    #[test]
    fn chars_per_page_is_47() {
        assert_eq!(CHARS_PER_PAGE, 47);
    }

    #[test]
    fn skipped_cell_is_excluded() {
        assert!(is_skipped_cell(SKIPPED_ROW, SKIPPED_COL));
        assert!(!is_skipped_cell(0, 0));
        assert!(!is_skipped_cell(SKIPPED_ROW, 0));
    }

    #[test]
    fn grid_to_char_index_covers_47() {
        let mut count = 0;
        for row in 0..ROWS {
            for col in 0..COLS {
                if let Some(idx) = grid_to_char_index(row, col) {
                    assert!(idx < CHARS_PER_PAGE, "idx={idx} out of range");
                    count += 1;
                }
            }
        }
        assert_eq!(count, CHARS_PER_PAGE);
    }

    #[test]
    fn mm_to_px_known_values() {
        // 25.4mm = 1inch = 300px at 300dpi
        assert!((mm_to_px(25.4) - 300.0).abs() < 1e-9);
        assert!((mm_to_px(0.0) - 0.0).abs() < 1e-9);
    }

    #[test]
    fn skipped_cell_correct() {
        assert!(is_skipped_cell(6, 2));
        assert!(!is_skipped_cell(5, 2));
        assert!(!is_skipped_cell(6, 1));
        assert!(!is_skipped_cell(0, 0));
        assert!(!is_skipped_cell(11, 3));
    }

    #[test]
    fn layout_id_is_v4() {
        // テンプレ v4（#142）。QR の `layout` と照合される識別子
        assert_eq!(LAYOUT_ID, "v4");
    }

    #[test]
    fn generated_consts_match_template_v4() {
        // layout.json（正本）から生成された全定数が v4 の幾何と一致することの固定。
        // build.rs の JSON パス対応付けを取り違えると、ここで落ちる。
        // 値を変えるときは layout.json と docs/template-spec.md を一緒に直す。
        assert_eq!(PAGE_WIDTH, 210.0);
        assert_eq!(PAGE_HEIGHT, 297.0);
        assert_eq!(MARGIN, 10.0);
        assert_eq!(HEADER_HEIGHT, 7.0);
        assert_eq!(BODY_START_X, 10.0);
        assert_eq!(BODY_START_Y, 28.0);
        assert_eq!(COLS, 4);
        assert_eq!(ROWS, 12);
        assert_eq!(COL_WIDTH, 47.0);
        assert_eq!(ROW_HEIGHT, 20.0);
        assert_eq!(CELL_SIZE, 15.0);
        assert_eq!(UNUSED_HEIGHT, 3.0);
        assert_eq!(CELL_GAP, 2.0);
        assert_eq!(SAMPLE_WIDTH, 10.0);
        assert_eq!(FRAME_LINE_WIDTH, 0.4);
        assert_eq!(GLYPH_BOX_SIZE, 14.6);
        assert_eq!(CELL_CROP_MARGIN, 0.4);
        assert_eq!(CELL_CROP_SIZE, 14.2);
        assert_eq!(UNITS_PER_EM, 1000.0);
        assert_eq!(EMBOX_BOTTOM_Y, -120.0);
        assert_eq!(TICK_LENGTH, 1.0);
        assert_eq!(TICK_LINE_WIDTH, 0.25);
        assert_eq!(QR_X, 20.0);
        assert_eq!(QR_Y, 267.0);
        assert_eq!(QR_SIZE, 15.0);
        assert_eq!(GRAY_BAR_STEPS, 10);
        assert_eq!(GRAY_BAR_STEP_SIZE, 5.0);
        assert_eq!(GRAY_BAR_LEFT_X, 2.0);
        assert_eq!(GRAY_BAR_RIGHT_X, 203.0);
        assert_eq!(GRAY_BAR_TOP_Y, 28.0);
        assert_eq!(GRAY_BAR_BOTTOM_Y, 272.0);
        assert_eq!(MARKER_SIZE, 8.0);
        assert_eq!((MARKER_TL.x, MARKER_TL.y, MARKER_TL.filled), (3.0, 3.0, true));
        assert_eq!((MARKER_TR.x, MARKER_TR.y, MARKER_TR.filled), (201.0, 3.0, false));
        assert_eq!(
            (MARKER_BL.x, MARKER_BL.y, MARKER_BL.filled),
            (3.0, 286.915, false)
        );
        assert_eq!(
            (MARKER_BR.x, MARKER_BR.y, MARKER_BR.filled),
            (201.0, 286.915, false)
        );
        assert_eq!(CENTER_MARKER_X, 103.0);
        assert_eq!(CENTER_MARKER_Y, 147.0);
        assert_eq!(CENTER_MARKER_SIZE, 6.0);
        assert_eq!(SKIPPED_ROW, 6);
        assert_eq!(SKIPPED_COL, 2);
    }
}
