/// テスト画像生成（generate サブコマンド）
/// A4 300dpi のテンプレートPNG相当を直接描画する
use image::{RgbaImage, Rgba};
use crate::layout;
use crate::qr;
use std::path::Path;

/// テンプレート画像を生成して保存
pub fn generate_template(output_path: &Path, with_glyphs: bool) -> Result<(), String> {
    let w = layout::image_width();
    let h = layout::image_height();
    log!("テンプレート生成: {w}x{h} px (A4 300dpi)");

    // 白背景
    let mut img = RgbaImage::from_pixel(w, h, Rgba([255, 255, 255, 255]));

    // 四隅マーカー
    draw_markers(&mut img);

    // セルグリッド
    draw_cell_grid(&mut img);

    // 中心マーカー（グリッド後に描画して罫線を上書き+白境界で隔離）
    draw_center_marker(&mut img);

    // グレースケールバー
    draw_gray_bars(&mut img);

    // QRコード
    let qr_data = serde_json::json!({
        "p": "mfc",
        "v": 2,
        "pg": 1,
        "t": 1,
        "m": 2
    });
    qr::draw_qr_on_image(&mut img, &qr_data.to_string())?;
    log!("  QRコード描画完了");

    // ダミー文字（--with-glyphs 時）
    if with_glyphs {
        draw_dummy_glyphs(&mut img);
    }

    // 保存
    if let Some(parent) = output_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("出力ディレクトリ作成エラー: {e}"))?;
    }
    img.save(output_path)
        .map_err(|e| format!("画像保存エラー: {e}"))?;
    log!("テンプレート保存: {}", output_path.display());

    Ok(())
}

/// 四隅マーカーを描画
fn draw_markers(img: &mut RgbaImage) {
    let markers = [
        layout::MARKER_TL,
        layout::MARKER_TR,
        layout::MARKER_BL,
        layout::MARKER_BR,
    ];

    for m in &markers {
        let (cx, cy) = layout::marker_center(m);
        let cx_px = layout::mm_to_px(cx).round() as i32;
        let cy_px = layout::mm_to_px(cy).round() as i32;
        let r = (layout::mm_to_px(layout::MARKER_SIZE / 2.0)).round() as i32;

        if m.filled {
            // 塗りつぶし円
            draw_filled_circle(img, cx_px, cy_px, r, Rgba([0, 0, 0, 255]));
        } else {
            // 枠線のみの円（線幅2px程度）
            draw_circle_outline(img, cx_px, cy_px, r, 2, Rgba([0, 0, 0, 255]));
        }
    }
    log!("  マーカー描画完了 (TL=filled, TR/BL/BR=outline)");
}

/// 塗りつぶし円を描画
fn draw_filled_circle(img: &mut RgbaImage, cx: i32, cy: i32, radius: i32, color: Rgba<u8>) {
    for dy in -radius..=radius {
        for dx in -radius..=radius {
            if dx * dx + dy * dy <= radius * radius {
                let px = cx + dx;
                let py = cy + dy;
                if px >= 0 && py >= 0 && (px as u32) < img.width() && (py as u32) < img.height() {
                    img.put_pixel(px as u32, py as u32, color);
                }
            }
        }
    }
}

/// 枠線のみの円を描画
fn draw_circle_outline(img: &mut RgbaImage, cx: i32, cy: i32, radius: i32, thickness: i32, color: Rgba<u8>) {
    let r_outer = radius;
    let r_inner = (radius - thickness).max(0);
    for dy in -r_outer..=r_outer {
        for dx in -r_outer..=r_outer {
            let dist_sq = dx * dx + dy * dy;
            if dist_sq <= r_outer * r_outer && dist_sq >= r_inner * r_inner {
                let px = cx + dx;
                let py = cy + dy;
                if px >= 0 && py >= 0 && (px as u32) < img.width() && (py as u32) < img.height() {
                    img.put_pixel(px as u32, py as u32, color);
                }
            }
        }
    }
}

/// 中心マーカーを描画（塗りつぶし四角 + 白アイソレーション境界）
/// グリッド罫線との接触を防ぐため、マーカー周囲に白い境界を確保してから描画
fn draw_center_marker(img: &mut RgbaImage) {
    let x = layout::mm_to_px(layout::CENTER_MARKER_X).round() as u32;
    let y = layout::mm_to_px(layout::CENTER_MARKER_Y).round() as u32;
    let size = layout::mm_to_px(layout::CENTER_MARKER_SIZE).round() as u32;
    let border = 4u32; // 白アイソレーション境界（px）
    let white = Rgba([255, 255, 255, 255]);
    let black = Rgba([0, 0, 0, 255]);
    // 周囲の罫線を白で上書きして隔離
    fill_rect(img, x.saturating_sub(border), y.saturating_sub(border),
              size + border * 2, size + border * 2, white);
    // 塗りつぶし四角
    fill_rect(img, x, y, size, size, black);
    log!("  中心マーカー描画完了 ({}x{}mm 塗りつぶし四角、白境界付き)", layout::CENTER_MARKER_SIZE, layout::CENTER_MARKER_SIZE);
}

/// 黒枠を描画する。公称位置（mm、枠線の中心）を中心に FRAME_LINE_WIDTH の太さで引く。
/// 4辺を塗りつぶし矩形で描くので、隣接する枠（マスと「使わない」欄）が辺を共有しても
/// 互いを消さない
fn draw_frame(img: &mut RgbaImage, x_mm: f64, y_mm: f64, w_mm: f64, h_mm: f64) {
    let black = Rgba([0, 0, 0, 255]);
    let half = layout::FRAME_LINE_WIDTH / 2.0;
    let x0 = layout::mm_to_px(x_mm - half).round() as u32;
    let y0 = layout::mm_to_px(y_mm - half).round() as u32;
    let x1 = layout::mm_to_px(x_mm + w_mm + half).round() as u32;
    let y1 = layout::mm_to_px(y_mm + h_mm + half).round() as u32;
    let t = layout::mm_to_px(layout::FRAME_LINE_WIDTH).round().max(1.0) as u32;
    fill_rect(img, x0, y0, x1 - x0, t, black); // 上辺
    fill_rect(img, x0, y1 - t, x1 - x0, t, black); // 下辺
    fill_rect(img, x0, y0, t, y1 - y0, black); // 左辺
    fill_rect(img, x1 - t, y0, t, y1 - y0, black); // 右辺
}

/// セルグリッドを描画（黒枠のみ。枠の内側にガイドは置かない）
fn draw_cell_grid(img: &mut RgbaImage) {
    let black = Rgba([0, 0, 0, 255]);
    let half = layout::FRAME_LINE_WIDTH / 2.0;
    let tick_w = layout::mm_to_px(layout::TICK_LINE_WIDTH).round().max(1.0) as u32;
    let tick_len = layout::mm_to_px(layout::TICK_LENGTH).round() as u32;

    for row in 0..layout::ROWS {
        for col in 0..layout::COLS {
            if layout::is_skipped_cell(row, col) {
                continue;
            }
            for cell_idx in 0..2 {
                let (mm_x, mm_y) = layout::get_cell_position(row, col, cell_idx);

                // 黒枠（文字を書く枠）
                draw_frame(img, mm_x, mm_y, layout::CELL_SIZE, layout::CELL_SIZE);
                // 「使わない」欄（黒枠のみ・中身は空。枠の直下に隣接）
                draw_frame(
                    img,
                    mm_x,
                    mm_y + layout::CELL_SIZE,
                    layout::CELL_SIZE,
                    layout::UNUSED_HEIGHT,
                );

                // 英数字用の目盛り（黒枠の外側）
                // ベースライン: 枠の左外、枠の内側下端から BASELINE_TICK_OFFSET_MM 上
                let baseline_y = layout::mm_to_px(
                    mm_y + layout::CELL_SIZE - half - layout::BASELINE_TICK_OFFSET_MM,
                )
                .round() as u32;
                let bx = layout::mm_to_px(mm_x - half).round() as u32;
                fill_rect(img, bx - tick_len, baseline_y - tick_w / 2, tick_len, tick_w, black);
                // センター: 枠の上外、枠の水平中央
                let cx = layout::mm_to_px(mm_x + layout::CELL_SIZE / 2.0).round() as u32;
                let ty = layout::mm_to_px(mm_y - half).round() as u32;
                fill_rect(img, cx - tick_w / 2, ty - tick_len, tick_w, tick_len, black);
            }
        }
    }
    log!("  セルグリッド描画完了 ({}列×{}行×2マス)", layout::COLS, layout::ROWS);
}

/// グレースケールバーを描画（左右に10段階）
fn draw_gray_bars(img: &mut RgbaImage) {
    let bar_w_px = layout::mm_to_px(layout::GRAY_BAR_STEP_SIZE).round() as u32;

    // 左右バーのY座標範囲
    let top_y = layout::mm_to_px(layout::GRAY_BAR_TOP_Y).round() as u32;
    let bottom_y = layout::mm_to_px(layout::GRAY_BAR_BOTTOM_Y).round() as u32;
    let total_h = bottom_y - top_y;

    // 10段階を均等配置
    let actual_step_h = total_h / layout::GRAY_BAR_STEPS as u32;

    for i in 0..layout::GRAY_BAR_STEPS {
        let intensity = (i as f64 / layout::GRAY_BAR_STEPS as f64 * 255.0).round() as u8;
        let color = Rgba([intensity, intensity, intensity, 255]);
        let y_start = top_y + i as u32 * actual_step_h;

        // 左バー
        let left_x = layout::mm_to_px(layout::GRAY_BAR_LEFT_X).round() as u32;
        fill_rect(img, left_x, y_start, bar_w_px, actual_step_h, color);

        // 右バー
        let right_x = layout::mm_to_px(layout::GRAY_BAR_RIGHT_X).round() as u32;
        fill_rect(img, right_x, y_start, bar_w_px, actual_step_h, color);
    }
    log!("  グレースケールバー描画完了 ({}段階)", layout::GRAY_BAR_STEPS);
}

/// 塗りつぶし矩形
fn fill_rect(img: &mut RgbaImage, x: u32, y: u32, w: u32, h: u32, color: Rgba<u8>) {
    for dy in 0..h {
        for dx in 0..w {
            let px = x + dx;
            let py = y + dy;
            if px < img.width() && py < img.height() {
                img.put_pixel(px, py, color);
            }
        }
    }
}

/// ダミー文字と「使わない」欄の書き込みを描画（採用判定テスト用）
/// 全パターンを網羅的にテスト
fn draw_dummy_glyphs(img: &mut RgbaImage) {
    let black = Rgba([0, 0, 0, 255]);

    // (row, col, cell_idx, fill_ratio, unused_mark)
    // fill_ratio: 0.0 = 字なし。unused_mark: 「使わない」欄に書き込みがあるか
    let test_cells: &[(usize, usize, usize, f64, bool)] = &[
        // Row0 Col0: 両方記入、欄は空 → 候補2つ → 右(I1)を採用
        (0, 0, 0, 0.5, false),
        (0, 0, 1, 0.5, false),
        // Row0 Col1: 右だけ「使わない」 → 候補は左だけ → 左(I0)を採用
        (0, 1, 0, 0.5, false),
        (0, 1, 1, 0.5, true),
        // Row0 Col2: 両方「使わない」 → 候補0 → 採用なし
        (0, 2, 0, 0.5, true),
        (0, 2, 1, 0.5, true),
        // Row1 Col0: 片方だけ記入 → それを採用
        (1, 0, 0, 0.5, false),
        // Row1 Col1: 左だけ「使わない」 → 候補は右だけ → 右(I1)を採用
        (1, 1, 0, 0.5, true),
        (1, 1, 1, 0.5, false),
        // Row1 Col2: 両方空 → 採用なし（何も描画しない）
        // Row1 Col3: 小さい文字の検出限界テスト
        (1, 3, 0, 0.1, false),
        // Row2 Col0: 字なしで欄だけ書き込み → 候補なし（採用なし）
        (2, 0, 0, 0.0, true),
    ];

    for &(row, col, cell_idx, fill_ratio, unused_mark) in test_cells {
        // 黒枠の内側（グリフ領域）の中央にダミー描画
        let (mm_x, mm_y) = layout::get_cell_position(row, col, cell_idx);
        let box_px = layout::mm_to_px(layout::GLYPH_BOX_SIZE).round() as u32;
        let px_x = layout::mm_to_px(mm_x + layout::FRAME_LINE_WIDTH / 2.0).round() as u32;
        let px_y = layout::mm_to_px(mm_y + layout::FRAME_LINE_WIDTH / 2.0).round() as u32;
        let glyph_size = (box_px as f64 * fill_ratio).round() as u32;
        if glyph_size > 0 {
            let glyph_offset = (box_px - glyph_size) / 2;
            fill_rect(img, px_x + glyph_offset, px_y + glyph_offset, glyph_size, glyph_size, black);
        }

        // 「使わない」欄に書き込み（形は問わない。ここでは欄を横切る太めの斜線）
        if unused_mark {
            let ux0 = layout::mm_to_px(mm_x + 2.0).round() as i32;
            let ux1 = layout::mm_to_px(mm_x + layout::CELL_SIZE - 2.0).round() as i32;
            let uy0 = layout::mm_to_px(mm_y + layout::CELL_SIZE + 0.9).round() as i32;
            let uy1 = layout::mm_to_px(mm_y + layout::CELL_SIZE + layout::UNUSED_HEIGHT - 0.9)
                .round() as i32;
            let steps = ux1 - ux0;
            for i in 0..steps {
                let x = ux0 + i;
                let y = uy0 + (uy1 - uy0) * i / steps.max(1);
                for t in -2i32..=2 {
                    let py = y + t;
                    if x >= 0 && py >= 0 && (x as u32) < img.width() && (py as u32) < img.height() {
                        img.put_pixel(x as u32, py as u32, black);
                    }
                }
            }
        }
    }

    log!("  ダミー文字+「使わない」欄の書き込み描画完了 (採用判定テスト用)");
}

