// セル切り出し + 「使わない」欄解析 + 採用判定
use image::{RgbaImage, Rgba};
use serde::{Serialize, Deserialize};
use crate::layout;
use crate::frame::{self, CellFrame};

#[cfg(not(target_arch = "wasm32"))]
use std::path::Path;

/// セルの字あり判定で、crop の外周から無視する幅の比率（片側）。
/// crop は黒枠の内側のほぼ全体（14.2mm）で、黒枠の内側全体が字の領域になる（#142）。
/// 枠の消し残しが写りやすい外周 5%（約 0.67mm）だけを字の有無の判定から外し、中央の約 12.8mm 四方
/// （黒枠内側の約 88%）で数える。crop は黒枠の内縁より 0.2mm 内側から始まるので、枠の内縁から
/// 約 0.9mm の内側までが判定に入る。枠いっぱいに書くので、枠の隅に小さく書く「、」などが
/// 字なしに落ちないよう、外周は 5% だけに留める
const INK_REGION_MARGIN_RATIO: f64 = 0.05;

/// 1マスの解析結果
#[derive(Debug, Serialize, Deserialize)]
pub struct SlotResult {
    pub cell_index: usize,   // 0=左, 1=右
    /// 字がない（黒枠の内側にインクがない）
    pub is_empty: bool,
    pub black_ratio: f64,
    /// 「使わない」欄に書き込みがある（形は問わない）
    pub unused_mark: bool,
    /// 「使わない」欄の書き込み画素の面積比（デバッグ用）
    pub unused_ratio: f64,
}

impl SlotResult {
    /// 採用候補か: 字があり、「使わない」欄に書き込みがない
    pub fn is_candidate(&self) -> bool {
        !self.is_empty && !self.unused_mark
    }

    /// 「使わない」印で除外された字か: 字があり、「使わない」欄に書き込みがある
    pub fn is_excluded_by_unused(&self) -> bool {
        !self.is_empty && self.unused_mark
    }
}

/// 1文字（2マス）の採用判定結果
#[derive(Debug, Serialize, Deserialize)]
pub struct CharResult {
    pub row: usize,
    pub col: usize,
    pub slots: [SlotResult; 2],
    pub adopted: Vec<usize>,     // 採用されたセルインデックス
    /// 「使わない」印で除外されたセルインデックス（字はあるが欄に書き込みがある）。
    /// レビュー画面で一覧し、戻せるようにするため黙って捨てない
    pub excluded: Vec<usize>,
    pub adoption_reason: String, // 採用理由（デバッグ用）
}

/// 1マスを解析する: 字の有無と「使わない」欄の書き込み
fn analyze_slot(
    img: &RgbaImage,
    row: usize,
    col: usize,
    cell_idx: usize,
    paper_luma: f64,
) -> SlotResult {
    // 黒枠の4辺にセルごとに吸着し、字の領域と「使わない」欄の判定領域を枠に追従させる（#143）
    let frame = frame::locate(img, row, col, cell_idx);
    let cell_img = crop_cell(img, row, col, cell_idx, &frame);
    let black_ratio = measure_inner_black_ratio(&cell_img, INK_REGION_MARGIN_RATIO);
    let is_empty = black_ratio < 0.02;

    let (mm_x, mm_y) = layout::get_cell_position(row, col, cell_idx);
    let unused_ratio =
        measure_unused_box_ratio(img, &frame, mm_x, mm_y + layout::CELL_SIZE, paper_luma);
    let unused_mark = unused_ratio >= layout::UNUSED_INK_AREA_MIN;

    log!(
        "  R{row:02}C{col:02}_I{cell_idx}: black={:.1}% {} unused={}({:.1}%)",
        black_ratio * 100.0,
        if is_empty { "空" } else { "非空" },
        if unused_mark { "書き込みあり" } else { "空欄" },
        unused_ratio * 100.0,
    );

    SlotResult {
        cell_index: cell_idx,
        is_empty,
        black_ratio,
        unused_mark,
        unused_ratio,
    }
}

/// 1文字の判定結果をログに出して CharResult にまとめる
fn finish_char(row: usize, col: usize, slots: Vec<SlotResult>) -> CharResult {
    let (adopted, excluded, reason) = judge_adoption(&slots);

    if !adopted.is_empty() || slots.iter().any(|s| !s.is_empty) {
        log!("  → R{row:02}C{col:02} 採用: {:?} 除外: {:?} ({})", adopted, excluded, reason);
    }

    let mut it = slots.into_iter();
    let slots_arr = [it.next().expect("slot 0"), it.next().expect("slot 1")];
    CharResult {
        row,
        col,
        slots: slots_arr,
        adopted,
        excluded,
        adoption_reason: reason,
    }
}

/// CLI用: 全47文字を処理してファイルに保存
#[cfg(not(target_arch = "wasm32"))]
pub fn extract_and_judge(img: &RgbaImage, output_dir: &Path) -> Result<Vec<CharResult>, String> {
    std::fs::create_dir_all(output_dir)
        .map_err(|e| format!("セル出力ディレクトリ作成エラー: {e}"))?;

    let paper_luma = estimate_paper_luma(img);

    let mut results = Vec::new();
    let mut total_adopted = 0usize;
    let mut total_empty = 0usize;

    // 輪郭ベクター化の cmd/glyph 計測（#112）: 非空グリフの (単純化前, 単純化後, ランレングス)
    let mut cmd_glyphs = 0usize;
    let mut cmd_raw_sum = 0usize;
    let mut cmd_simplified_sum = 0usize;
    let mut cmd_runlength_sum = 0usize;

    for row in 0..layout::ROWS {
        for col in 0..layout::COLS {
            if layout::is_skipped_cell(row, col) {
                continue;
            }
            let mut slots = Vec::new();

            for cell_idx in 0..2 {
                slots.push(analyze_slot(img, row, col, cell_idx, paper_luma));

                // ベクター化入力は WASM 経路（pipeline.rs）と同じ標準 crop を使う
                // （セル→em 固定変換は crop の物理寸法 CELL_CROP_SIZE を前提にしている）
                let vec_cell = extract_cell_image_raw(img, row, col, cell_idx);

                // 生セル画像（ベクター化入力と同じ crop）
                let filename_raw = format!("R{row:02}C{col:02}_I{cell_idx}_raw.png");
                vec_cell.save(output_dir.join(&filename_raw))
                    .map_err(|e| format!("セル保存エラー {filename_raw}: {e}"))?;

                // 二値化+品質ゲート（#110）はセルごとに1回だけ実行し、
                // プレビュー画像とベクター化の両方に同じバイナリを使い回す（pipeline.rs と同じ流儀）
                let (gated_binary, quality) =
                    crate::vectorizer::binarize_with_quality(&vec_cell);
                let binarized = crate::vectorizer::binary_to_rgba(
                    &gated_binary,
                    vec_cell.width(),
                    vec_cell.height(),
                );
                let filename = format!("R{row:02}C{col:02}_I{cell_idx}.png");
                binarized.save(output_dir.join(&filename))
                    .map_err(|e| format!("セル保存エラー {filename}: {e}"))?;

                // ベジェパス（JSON + SVG）
                let paths = crate::vectorizer::vectorize_binary(
                    &gated_binary,
                    vec_cell.width(),
                    vec_cell.height(),
                );
                let json = serde_json::to_string_pretty(&paths)
                    .map_err(|e| format!("paths JSONシリアライズエラー: {e}"))?;
                let json_filename = format!("R{row:02}C{col:02}_I{cell_idx}_paths.json");
                std::fs::write(output_dir.join(&json_filename), json)
                    .map_err(|e| format!("paths JSON保存エラー {json_filename}: {e}"))?;

                let svg = crate::vectorizer::paths_to_svg(&paths);
                let svg_filename = format!("R{row:02}C{col:02}_I{cell_idx}_paths.svg");
                std::fs::write(output_dir.join(&svg_filename), svg)
                    .map_err(|e| format!("paths SVG保存エラー {svg_filename}: {e}"))?;

                // ジャギー比較用にランレングス方式（フォールバック）の SVG も並置出力（#112）
                let rl_paths = crate::vectorizer::vectorize_binary_runlength(
                    &gated_binary,
                    vec_cell.width(),
                    vec_cell.height(),
                );
                let rl_svg = crate::vectorizer::paths_to_svg(&rl_paths);
                let rl_svg_filename = format!("R{row:02}C{col:02}_I{cell_idx}_paths_runlength.svg");
                std::fs::write(output_dir.join(&rl_svg_filename), rl_svg)
                    .map_err(|e| format!("runlength SVG保存エラー {rl_svg_filename}: {e}"))?;

                // cmd/glyph 3点計測（#112）: 非空グリフのみ集計
                if !paths.is_empty() {
                    let (raw, simplified, runlength) = crate::vectorizer::vectorize_command_counts(
                        &gated_binary,
                        vec_cell.width(),
                        vec_cell.height(),
                    );
                    cmd_glyphs += 1;
                    cmd_raw_sum += raw;
                    cmd_simplified_sum += simplified;
                    cmd_runlength_sum += runlength;
                    log!(
                        "  R{row:02}C{col:02}_I{cell_idx} cmd: 単純化前={raw} 輪郭={simplified} ランレングス={runlength}"
                    );
                }

                if quality.needs_review {
                    log!(
                        "  ⚠ R{row:02}C{col:02}_I{cell_idx}: 品質ゲート要確認 (removed={}, removed_area={:.2}%, kept={}, ink={:.1}%)",
                        quality.removed_components,
                        quality.removed_area_ratio * 100.0,
                        quality.kept_components,
                        quality.ink_ratio * 100.0,
                    );
                }
            }

            let result = finish_char(row, col, slots);
            if result.adopted.is_empty() {
                total_empty += 1;
            } else {
                total_adopted += 1;
            }
            results.push(result);
        }
    }

    log!("\n  文字サマリー: 採用={total_adopted}, 空={total_empty}, 合計={}", results.len());
    if cmd_glyphs > 0 {
        let n = cmd_glyphs as f64;
        log!(
            "  cmd/glyph 平均（非空{cmd_glyphs}字）: 単純化前={:.1} 輪郭={:.1} ランレングス={:.1}（削減 {:.1}x）",
            cmd_raw_sum as f64 / n,
            cmd_simplified_sum as f64 / n,
            cmd_runlength_sum as f64 / n,
            cmd_runlength_sum as f64 / cmd_simplified_sum.max(1) as f64,
        );
    }
    Ok(results)
}

/// WASM用: 全47文字を処理（ファイル保存なし）
pub fn extract_and_judge_in_memory(img: &RgbaImage) -> Result<Vec<CharResult>, String> {
    let paper_luma = estimate_paper_luma(img);

    let mut results = Vec::new();
    let mut total_adopted = 0usize;
    let mut total_empty = 0usize;

    for row in 0..layout::ROWS {
        for col in 0..layout::COLS {
            if layout::is_skipped_cell(row, col) {
                continue;
            }
            let slots: Vec<SlotResult> = (0..2)
                .map(|cell_idx| analyze_slot(img, row, col, cell_idx, paper_luma))
                .collect();

            let result = finish_char(row, col, slots);
            if result.adopted.is_empty() {
                total_empty += 1;
            } else {
                total_adopted += 1;
            }
            results.push(result);
        }
    }

    log!("  文字サマリー: 採用={total_adopted}, 空={total_empty}, 合計={}", results.len());
    Ok(results)
}

/// セル画像を切り出して返す（生RGBA、ベクター化前の内部処理用）
///
/// セルごとに黒枠の4辺を検出して吸着し（frame.rs, #143）、枠の内側を切り出す。
/// マージンは layout::CELL_CROP_MARGIN（公称の枠位置＝線の中心から内側。線の内縁より少し内側）。
/// この crop の物理寸法（CELL_CROP_SIZE 四方）が vectorizer.rs のセル→em 固定変換の前提なので、
/// 変更は必ず layout の定数を通すこと。
pub fn extract_cell_image_raw(img: &RgbaImage, row: usize, col: usize, cell_index: usize) -> RgbaImage {
    let frame = frame::locate(img, row, col, cell_index);
    crop_cell(img, row, col, cell_index, &frame)
}

/// 検出済みの枠に沿って crop する。出力の各画素は、公称の crop 位置を枠の4隅へ写した先を
/// 双線形補間で読む（枠が公称どおりなら元画像の画素そのまま）
fn crop_cell(img: &RgbaImage, row: usize, col: usize, cell_index: usize, frame: &CellFrame) -> RgbaImage {
    let crop_size_px = layout::mm_to_px(layout::CELL_CROP_SIZE).round() as u32;
    let (mm_x, mm_y) = layout::get_cell_position(row, col, cell_index);
    let x0 = layout::mm_to_px(mm_x + layout::CELL_CROP_MARGIN).round();
    let y0 = layout::mm_to_px(mm_y + layout::CELL_CROP_MARGIN).round();
    let mut out = RgbaImage::new(crop_size_px, crop_size_px);
    for j in 0..crop_size_px {
        for i in 0..crop_size_px {
            let (sx, sy) = frame.map(x0 + i as f64 + 0.5, y0 + j as f64 + 0.5);
            out.put_pixel(i, j, Rgba(frame::sample_bilinear(img, sx, sy)));
        }
    }
    out
}

/// セル画像を切り出して二値化済み（白背景+黒ストローク）RGBA として返す
/// JS プレビューと Rust のベクター化が同じ入力を使えるようにする
pub fn extract_cell_image(img: &RgbaImage, row: usize, col: usize, cell_index: usize) -> RgbaImage {
    let raw = extract_cell_image_raw(img, row, col, cell_index);
    crate::vectorizer::binarize_to_rgba(&raw)
}

/// 採用判定: docs/template-spec.md の採用ルール
///
/// 候補 = 字があり、「使わない」欄に書き込みがないマス。
/// - 候補が 0 → 採用なし（字なし、または全部「使わない」）
/// - 候補が 1 → その候補を採用
/// - 候補が 2 → 右（I1・後書き）を採用
///
/// 戻り値: (採用セル, 「使わない」印で除外されたセル, 理由)
fn judge_adoption(slots: &[SlotResult]) -> (Vec<usize>, Vec<usize>, String) {
    let candidates: Vec<usize> = slots.iter()
        .filter(|s| s.is_candidate())
        .map(|s| s.cell_index)
        .collect();
    let excluded: Vec<usize> = slots.iter()
        .filter(|s| s.is_excluded_by_unused())
        .map(|s| s.cell_index)
        .collect();

    match candidates.len() {
        0 => {
            let reason = if excluded.is_empty() {
                "字なし → 採用なし".to_string()
            } else {
                "字は「使わない」印あり → 採用なし".to_string()
            };
            (vec![], excluded, reason)
        }
        1 => {
            let idx = candidates[0];
            (vec![idx], excluded, format!("候補1つ → I{idx}を採用"))
        }
        _ => (vec![1], excluded, "候補2つ → 右(I1)を採用".to_string()),
    }
}

/// 紙の輝度の下限。これ未満は手書き・印字のインクとみなして紙の推定から除く
const PAPER_LUMINANCE_FLOOR: usize = 100;

/// 紙の輝度 = ページ全体の輝度ヒストグラムの最頻値（輝度 `PAPER_LUMINANCE_FLOOR` 未満は除く）。
/// 該当する画素が1つもなければ None。紙白正規化（pipeline）と「使わない」欄の
/// 相対濃度の基準（`estimate_paper_luma`）が共有する
pub(crate) fn paper_luminance_mode(img: &RgbaImage) -> Option<u32> {
    let mut hist = [0u64; 256];
    for p in img.pixels() {
        let lum = (p[0] as u32 * 299 + p[1] as u32 * 587 + p[2] as u32 * 114) / 1000;
        hist[lum.min(255) as usize] += 1;
    }
    let mut mode = None;
    let mut mode_count = 0u64;
    for (i, &c) in hist.iter().enumerate().skip(PAPER_LUMINANCE_FLOOR) {
        if c > mode_count {
            mode_count = c;
            mode = Some(i as u32);
        }
    }
    mode
}

/// 紙の白の明るさを推定する。「使わない」欄の相対濃度の基準に使う。
/// 紙がほぼ見つからない異常入力は 255（純白）を返す
fn estimate_paper_luma(img: &RgbaImage) -> f64 {
    paper_luminance_mode(img).unwrap_or(255) as f64
}

/// 「使わない」欄の書き込み面積比を測る。
///
/// 欄（公称位置 x_mm, y_mm、幅 CELL_SIZE × 高さ UNUSED_HEIGHT、枠線の中心）の内側を
/// UNUSED_INNER_MARGIN_MM だけ内寄せした領域で、紙の白に対する相対濃度
/// `(paper_luma - 輝度) / paper_luma` が UNUSED_INK_DENSITY_MIN 以上の画素の割合を返す。
/// 領域は検出した枠（`frame`）に追従する（#143）。形は問わない（線・点・塗り何でもよい）
fn measure_unused_box_ratio(
    img: &RgbaImage,
    frame: &CellFrame,
    x_mm: f64,
    y_mm: f64,
    paper_luma: f64,
) -> f64 {
    let m = layout::UNUSED_INNER_MARGIN_MM;
    let x0 = layout::mm_to_px(x_mm + m).round() as u32;
    let y0 = layout::mm_to_px(y_mm + m).round() as u32;
    let x1 = layout::mm_to_px(x_mm + layout::CELL_SIZE - m).round() as u32;
    let y1 = layout::mm_to_px(y_mm + layout::UNUSED_HEIGHT - m).round() as u32;
    unused_region_ratio(img, frame, x0, y0, x1, y1, paper_luma)
}

/// 公称座標の領域 [x0,x1) × [y0,y1) を枠に追従させて読み、書き込み画素の面積比を返す（画像外は数えない）
fn unused_region_ratio(
    img: &RgbaImage,
    frame: &CellFrame,
    x0: u32,
    y0: u32,
    x1: u32,
    y1: u32,
    paper_luma: f64,
) -> f64 {
    if x0 >= x1 || y0 >= y1 || paper_luma <= 0.0 {
        return 0.0;
    }
    let mut ink = 0u64;
    let mut total = 0u64;
    for y in y0..y1 {
        for x in x0..x1 {
            let (sx, sy) = frame.map(x as f64 + 0.5, y as f64 + 0.5);
            let (sx, sy) = (sx.floor(), sy.floor());
            if sx < 0.0 || sy < 0.0 || sx >= img.width() as f64 || sy >= img.height() as f64 {
                continue;
            }
            let p = img.get_pixel(sx as u32, sy as u32);
            let lum = (p[0] as f64 * 0.299 + p[1] as f64 * 0.587 + p[2] as f64 * 0.114)
                .min(paper_luma);
            let density = (paper_luma - lum) / paper_luma;
            if density >= layout::UNUSED_INK_DENSITY_MIN {
                ink += 1;
            }
            total += 1;
        }
    }
    if total == 0 {
        return 0.0;
    }
    ink as f64 / total as f64
}

/// 内側領域の黒ピクセル率を計測（Sauvola適応的二値化）
fn measure_inner_black_ratio(img: &RgbaImage, margin_ratio: f64) -> f64 {
    let w = img.width();
    let h = img.height();
    let margin_x = (w as f64 * margin_ratio).round() as u32;
    let margin_y = (h as f64 * margin_ratio).round() as u32;

    let end_x = w.saturating_sub(margin_x);
    let end_y = h.saturating_sub(margin_y);
    if margin_x >= end_x || margin_y >= end_y {
        return 0.0;
    }

    // 画像全体でSauvola二値化（局所的な閾値を正しく計算するため）
    let gray = rgba_to_gray(img);
    let gray = if !crate::ablate::off("moire") && detect_moire(&gray, w, h) {
        median_filter_3x3(&gray, w, h)
    } else {
        gray
    };
    let gray = if crate::ablate::off("clahe") { gray } else { apply_clahe(&gray, w, h) };
    let binary = binarize_hybrid(&gray, w, h);
    let mut binary = if crate::ablate::off("open_close") { binary } else { morphological_open_close(&binary, w, h) };
    // 孤立スペック除去: モルフォロジを生き残った小さな黒ブロブ（シアン残骸・点ノイズ）を消す。
    // これがないと数px角の残骸が複数あるだけで空欄セルが「非空」と誤判定され、空欄を黒グリフ化しうる。
    // 手書きストロークは連結成分が大きいので MIN_SPECK_AREA 程度では消えない（薄い細線でも面積は十分大きい）。
    if !crate::ablate::off("speck") {
        remove_small_black_components(&mut binary, w, h, MIN_SPECK_AREA);
    }

    // 内側領域のみカウント
    let mut black_count = 0u32;
    let mut total = 0u32;

    for y in margin_y..end_y {
        for x in margin_x..end_x {
            total += 1;
            if binary[(y * w + x) as usize] == 0 {
                black_count += 1;
            }
        }
    }

    if total > 0 {
        black_count as f64 / total as f64
    } else {
        0.0
    }
}

// ── セル品質ゲート（#110: 連結成分分析による枠残渣の決定論的除去） ──

/// 品質ゲートの境界帯の幅（px）。
/// モルフォロジ Closing の最終 Erosion は「画像外=白」扱いのため、二値化後の
/// 最外周1pxは常に白になる。境界から侵入した枠・罫線残渣は必ず2px目以降に
/// 残るので、帯を2pxにして「境界接触」を判定する。
const GATE_BORDER_BAND: u32 = 2;

/// 境界接触成分を「はみ出した手書きストローク」とみなして保護する面積比の下限。
/// セル全体に対する成分の占有率がこれ以上なら、除去せず needs_review だけ立てる。
/// 手書き文字の連結成分は太く面積が大きい（典型でセルの5〜15%）のに対し、
/// erase_grid_lines をすり抜けた枠・罫線残渣は細線で 1〜3% 程度に収まる。
const GATE_STROKE_PROTECT_AREA_RATIO: f64 = 0.04;

/// 境界接触成分を「罫線・枠線」とみなす bbox の最小辺の上限（px）。
/// バウンディングボックスの短辺がこれ以下の成分は面積に関わらず線残渣として
/// 除去する。手書きペンのストロークは 300DPI で 5px 以上の太さがあり、
/// はみ出し文字は成分全体（文字1字）の bbox が正方形に近くなるため誤爆しない。
const GATE_LINE_MAX_THICKNESS: u32 = 3;

/// needs_review を立てる除去面積比（除去した黒画素 / セル全画素）。
/// 内側の微小スペック除去は日常的に起きる正常動作なので、この閾値を超える
/// 「まとまった量の除去」だけを要確認にする。
const GATE_REVIEW_REMOVED_AREA_RATIO: f64 = 0.01;

/// 品質ゲートの結果（wasm 出力 JSON に載せて scanner / review UI へ伝搬する）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CellQuality {
    /// 除去した連結成分の数（境界接触 + 微小スペック）
    pub removed_components: usize,
    /// 除去した黒画素のセル全画素に対する比率
    pub removed_area_ratio: f64,
    /// ゲート通過後に残った黒連結成分の数
    pub kept_components: usize,
    /// ゲート通過後のインク率（黒画素 / セル全画素）。
    /// ゲートはインクブリード補正（1px erosion）より前に走るため、これは補正**前**の計測値
    pub ink_ratio: f64,
    /// 要確認フラグ。真なら review UI で「要確認」として見せる（黙って空に倒さない）
    pub needs_review: bool,
}

impl CellQuality {
    /// ゲート対象がない空入力用のデフォルト
    pub fn empty() -> Self {
        Self {
            removed_components: 0,
            removed_area_ratio: 0.0,
            kept_components: 0,
            ink_ratio: 0.0,
            needs_review: false,
        }
    }
}

/// セル品質ゲート: 二値化・モルフォロジ後の binary（0=黒/255=白）に対して
/// 8近傍ラベリングで黒連結成分を列挙し、以下を適用する。
///
/// 1. **境界接触成分の除去** — セル外周 GATE_BORDER_BAND px の帯に触れる成分は
///    枠・罫線残渣とみなして白に倒す。ただし「はみ出して書いた字」を消さない
///    安全弁として、面積比 >= GATE_STROKE_PROTECT_AREA_RATIO かつ bbox 短辺 >
///    GATE_LINE_MAX_THICKNESS の成分はストロークと判定して残し、needs_review だけ立てる。
///    帯内でも面積 < MIN_SPECK_AREA の微小成分はスペックノイズ扱いに降格して除去し、
///    それ単独では needs_review を立てない（エッジのダストでの偽陽性を防ぐ）。
/// 2. **面積フィルタ** — 境界に触れない成分でも面積 < MIN_SPECK_AREA は
///    スペックノイズとして除去（remove_small_black_components の一般化）。
/// 3. **品質スコア** — 除去数・除去面積比・残成分数・インク率から needs_review を決める。
///    条件（保守的）: 境界接触除去が発生 / 保護したはみ出しストロークがある /
///    除去面積比 > GATE_REVIEW_REMOVED_AREA_RATIO / 除去の結果 残成分がゼロ化。
pub fn apply_cell_quality_gate(binary: &mut [u8], w: u32, h: u32) -> CellQuality {
    let n = (w as usize) * (h as usize);
    if n == 0 || binary.len() < n {
        return CellQuality::empty();
    }

    let total = n as f64;
    let mut visited = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    let mut comp: Vec<usize> = Vec::new();

    let mut removed_components = 0usize;
    let mut removed_area = 0usize;
    let mut kept_components = 0usize;
    let mut kept_area = 0usize;
    let mut removed_border = 0usize;
    let mut protected_border_stroke = false;

    for start in 0..n {
        if visited[start] || binary[start] != 0 {
            continue;
        }
        // 8近傍で連結成分を収集
        comp.clear();
        stack.clear();
        stack.push(start);
        visited[start] = true;

        let mut touches_border = false;
        let (mut bx_min, mut bx_max, mut by_min, mut by_max) = (u32::MAX, 0u32, u32::MAX, 0u32);

        while let Some(idx) = stack.pop() {
            comp.push(idx);
            let x = (idx as u32) % w;
            let y = (idx as u32) / w;
            if x < GATE_BORDER_BAND
                || y < GATE_BORDER_BAND
                || x >= w.saturating_sub(GATE_BORDER_BAND)
                || y >= h.saturating_sub(GATE_BORDER_BAND)
            {
                touches_border = true;
            }
            bx_min = bx_min.min(x);
            bx_max = bx_max.max(x);
            by_min = by_min.min(y);
            by_max = by_max.max(y);

            for dy in -1i64..=1 {
                for dx in -1i64..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x as i64 + dx;
                    let ny = y as i64 + dy;
                    if nx < 0 || ny < 0 || nx >= w as i64 || ny >= h as i64 {
                        continue;
                    }
                    let ni = (ny as u32 * w + nx as u32) as usize;
                    if !visited[ni] && binary[ni] == 0 {
                        visited[ni] = true;
                        stack.push(ni);
                    }
                }
            }
        }

        let area = comp.len();
        let area_ratio = area as f64 / total;
        let bbox_min_dim = (bx_max - bx_min + 1).min(by_max - by_min + 1);

        let remove = if touches_border {
            if (area as u32) < MIN_SPECK_AREA {
                // 偽陽性の降格: 帯内でも微小成分はスペックノイズ扱いで除去する。
                // removed_border に数えない = それ単独では needs_review を立てない
                // （エッジの1pxダスト程度でセルが警告になるオオカミ少年化を防ぐ）
                true
            } else {
                let is_line = bbox_min_dim <= GATE_LINE_MAX_THICKNESS;
                let is_big = area_ratio >= GATE_STROKE_PROTECT_AREA_RATIO;
                if is_big && !is_line {
                    // 安全弁: はみ出して書いた字の可能性 → 消さずに要確認だけ立てる
                    protected_border_stroke = true;
                    false
                } else {
                    removed_border += 1;
                    true
                }
            }
        } else {
            // 面積フィルタ（境界非接触）: スペックノイズのみ除去
            (area as u32) < MIN_SPECK_AREA
        };

        if remove {
            removed_components += 1;
            removed_area += area;
            for &idx in &comp {
                binary[idx] = 255;
            }
        } else {
            kept_components += 1;
            kept_area += area;
        }
    }

    let removed_area_ratio = removed_area as f64 / total;
    let zeroed = removed_components > 0 && kept_components == 0;
    let needs_review = removed_border > 0
        || protected_border_stroke
        || removed_area_ratio > GATE_REVIEW_REMOVED_AREA_RATIO
        || zeroed;

    CellQuality {
        removed_components,
        removed_area_ratio,
        kept_components,
        // 注意: ゲートはインクブリード補正（1px erosion）より前に走るため、
        // ink_ratio は補正前の計測値（最終グリフのインク率より少し大きめに出る）
        ink_ratio: kept_area as f64 / total,
        needs_review,
    }
}

/// 空欄判定用スペック除去のしきい値（連結成分の面積、px）。
/// 想定する残骸は 3px 角程度（面積 9）のシアン点ノイズなので、面積 9 以下（< 10）だけを消す。
/// 必要十分な最小値に絞ることで、かすれた細線が断片化しても消し過ぎないようにする。
/// 手書きの細線は連結成分が長く面積が十分大きいため、この値では消えない。
const MIN_SPECK_AREA: u32 = 10;

/// 面積が min_area 未満の黒連結成分（4近傍）を白で塗りつぶす。
/// binary は 0=黒(前景) / 非0=白(背景) の規約。
fn remove_small_black_components(binary: &mut [u8], w: u32, h: u32, min_area: u32) {
    let n = (w as usize) * (h as usize);
    if binary.len() < n {
        return;
    }
    let mut visited = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    let mut comp: Vec<usize> = Vec::new();

    for start in 0..n {
        if visited[start] || binary[start] != 0 {
            continue;
        }
        comp.clear();
        stack.clear();
        stack.push(start);
        visited[start] = true;

        while let Some(idx) = stack.pop() {
            comp.push(idx);
            let x = (idx as u32) % w;
            let y = (idx as u32) / w;
            if x > 0 {
                let ni = idx - 1;
                if !visited[ni] && binary[ni] == 0 {
                    visited[ni] = true;
                    stack.push(ni);
                }
            }
            if x + 1 < w {
                let ni = idx + 1;
                if !visited[ni] && binary[ni] == 0 {
                    visited[ni] = true;
                    stack.push(ni);
                }
            }
            if y > 0 {
                let ni = idx - w as usize;
                if !visited[ni] && binary[ni] == 0 {
                    visited[ni] = true;
                    stack.push(ni);
                }
            }
            if y + 1 < h {
                let ni = idx + w as usize;
                if !visited[ni] && binary[ni] == 0 {
                    visited[ni] = true;
                    stack.push(ni);
                }
            }
        }

        if (comp.len() as u32) < min_area {
            for &idx in &comp {
                binary[idx] = 255; // 白に倒す
            }
        }
    }
}

// ── CLAHE（ローカルコントラスト正規化） ──

const CLAHE_GRID: u32 = 4;   // タイル分割数
const CLAHE_CLIP: f64 = 3.0; // クリッピング係数

/// グレースケール画像にCLAHE（Contrast Limited Adaptive Histogram Equalization）を適用
fn apply_clahe(gray: &[u8], w: u32, h: u32) -> Vec<u8> {
    if w == 0 || h == 0 {
        return vec![];
    }

    let grid = CLAHE_GRID;
    let tile_w = w / grid;
    let tile_h = h / grid;

    if tile_w == 0 || tile_h == 0 {
        return gray.to_vec();
    }

    // 各タイルのLUT（ルックアップテーブル）を計算
    let mut luts = vec![[0u8; 256]; (grid * grid) as usize];

    for ty in 0..grid {
        for tx in 0..grid {
            let x0 = tx * tile_w;
            let y0 = ty * tile_h;
            let x1 = if tx == grid - 1 { w } else { x0 + tile_w };
            let y1 = if ty == grid - 1 { h } else { y0 + tile_h };

            // ヒストグラム計算
            let mut hist = [0u32; 256];
            let mut pixel_count = 0u32;
            for y in y0..y1 {
                for x in x0..x1 {
                    hist[gray[(y * w + x) as usize] as usize] += 1;
                    pixel_count += 1;
                }
            }

            if pixel_count == 0 {
                continue;
            }

            // クリッピング
            let clip_limit = (CLAHE_CLIP * pixel_count as f64 / 256.0).max(1.0) as u32;
            let mut excess = 0u32;
            for bin in hist.iter_mut() {
                if *bin > clip_limit {
                    excess += *bin - clip_limit;
                    *bin = clip_limit;
                }
            }
            // 超過分を均等再配分
            let per_bin = excess / 256;
            let remainder = (excess % 256) as usize;
            for (i, bin) in hist.iter_mut().enumerate() {
                *bin += per_bin;
                if i < remainder {
                    *bin += 1;
                }
            }

            // CDF計算 → LUT生成
            let mut cdf = [0u32; 256];
            cdf[0] = hist[0];
            for i in 1..256 {
                cdf[i] = cdf[i - 1] + hist[i];
            }
            let cdf_min = cdf.iter().copied().find(|&v| v > 0).unwrap_or(0);
            let denom = pixel_count.saturating_sub(cdf_min);

            let lut = &mut luts[(ty * grid + tx) as usize];
            for i in 0..256 {
                if denom == 0 {
                    lut[i] = i as u8;
                } else {
                    lut[i] = ((cdf[i].saturating_sub(cdf_min) as f64 * 255.0 / denom as f64)
                        .round()
                        .clamp(0.0, 255.0)) as u8;
                }
            }
        }
    }

    // バイリニア補間で最終出力を生成
    let mut out = vec![0u8; (w * h) as usize];
    for y in 0..h {
        for x in 0..w {
            let val = gray[(y * w + x) as usize] as usize;

            // タイル中心座標を基準にした相対位置を計算
            // タイル中心: (tx + 0.5) * tile_w
            let fx = (x as f64 / tile_w as f64) - 0.5;
            let fy = (y as f64 / tile_h as f64) - 0.5;

            let tx0 = (fx.floor() as i32).clamp(0, grid as i32 - 1) as u32;
            let ty0 = (fy.floor() as i32).clamp(0, grid as i32 - 1) as u32;
            let tx1 = (tx0 + 1).min(grid - 1);
            let ty1 = (ty0 + 1).min(grid - 1);

            let ax = (fx - fx.floor()).clamp(0.0, 1.0);
            let ay = (fy - fy.floor()).clamp(0.0, 1.0);

            let v00 = luts[(ty0 * grid + tx0) as usize][val] as f64;
            let v10 = luts[(ty0 * grid + tx1) as usize][val] as f64;
            let v01 = luts[(ty1 * grid + tx0) as usize][val] as f64;
            let v11 = luts[(ty1 * grid + tx1) as usize][val] as f64;

            let top = v00 * (1.0 - ax) + v10 * ax;
            let bot = v01 * (1.0 - ax) + v11 * ax;
            let result = top * (1.0 - ay) + bot * ay;

            out[(y * w + x) as usize] = result.round().clamp(0.0, 255.0) as u8;
        }
    }

    out
}

// ── Sauvola 適応的二値化 ──

/// Sauvola法パラメータ
const SAUVOLA_K: f64 = 0.2;       // 感度パラメータ（文書画像の標準値）
const SAUVOLA_WINDOW: u32 = 15;   // 局所ウィンドウの一辺（300DPI、セル153×153px程度に適切）

/// RGBA画像をグレースケール配列に変換
fn rgba_to_gray(img: &RgbaImage) -> Vec<u8> {
    let w = img.width();
    let h = img.height();
    let mut gray = Vec::with_capacity((w * h) as usize);
    for y in 0..h {
        for x in 0..w {
            let p = img.get_pixel(x, y);
            let lum = (p[0] as f64 * 0.299 + p[1] as f64 * 0.587 + p[2] as f64 * 0.114) as u8;
            gray.push(lum);
        }
    }
    gray
}

/// Sauvola法による適応的二値化
/// Integral Image（累積和テーブル）で局所平均・分散をO(1)計算
/// 閾値: T = mean * (1 + k * (std_dev / R - 1))
fn sauvola_binarize(gray: &[u8], w: u32, h: u32, k: f64, window_size: u32) -> Vec<u8> {
    let r_const = 128.0;
    let half = (window_size / 2) as i32;

    let n = (w * h) as usize;
    if n == 0 {
        return vec![];
    }

    // Integral Image（累積和）と Integral Image^2（二乗累積和）を構築
    let mut sum = vec![0i64; n];
    let mut sq_sum = vec![0i64; n];

    for y in 0..h {
        for x in 0..w {
            let idx = (y * w + x) as usize;
            let val = gray[idx] as i64;
            let val_sq = val * val;

            let left = if x > 0 { sum[idx - 1] } else { 0 };
            let up = if y > 0 { sum[((y - 1) * w + x) as usize] } else { 0 };
            let diag = if x > 0 && y > 0 { sum[((y - 1) * w + x - 1) as usize] } else { 0 };
            sum[idx] = val + left + up - diag;

            let left_sq = if x > 0 { sq_sum[idx - 1] } else { 0 };
            let up_sq = if y > 0 { sq_sum[((y - 1) * w + x) as usize] } else { 0 };
            let diag_sq = if x > 0 && y > 0 { sq_sum[((y - 1) * w + x - 1) as usize] } else { 0 };
            sq_sum[idx] = val_sq + left_sq + up_sq - diag_sq;
        }
    }

    // 各ピクセルの閾値を計算
    let mut binary = vec![255u8; n]; // デフォルト白

    for y in 0..h as i32 {
        for x in 0..w as i32 {
            let x0 = (x - half).max(0);
            let y0 = (y - half).max(0);
            let x1 = (x + half).min(w as i32 - 1);
            let y1 = (y + half).min(h as i32 - 1);

            let count = ((x1 - x0 + 1) * (y1 - y0 + 1)) as f64;

            let s = rect_sum(&sum, w, x0, y0, x1, y1) as f64;
            let s2 = rect_sum(&sq_sum, w, x0, y0, x1, y1) as f64;

            let mean = s / count;
            let variance = (s2 / count - mean * mean).max(0.0);
            let std_dev = variance.sqrt();

            // Sauvola閾値: T = mean * (1 + k * (std/R - 1))
            let threshold = mean * (1.0 + k * (std_dev / r_const - 1.0));

            let idx = (y as u32 * w + x as u32) as usize;
            let val = gray[idx] as f64;
            if val < threshold {
                binary[idx] = 0; // 黒
            }
        }
    }

    binary
}

// ── ハイブリッド二値化（#136） ──

/// グローバル閾値（紙白正規化済み画像が前提）。輝度がこの値未満ならインクとみなす。
///
/// 較正値 180: 実写真（筆ペン, IMG_20260720_162145.jpg, session #136）で
/// 太い筆ペンストローク内部（輝度おおよそ20〜60）を確実にインク判定しつつ、
/// 枠線の消し残しや紙のムラ（輝度およそ200台後半〜白に近い、erase_grid_lines
/// 後段で大半は消えているが取りこぼしが輝度220以上に残る想定）を拾わない値として選定。
/// Sauvola単独の弱点（窓幅を超える太いストロークで局所コントラストが消え内部を
/// 背景と誤判定する = 空洞化）を、紙白正規化済みという前提を活かした固定閾値で補う。
const GLOBAL_INK_THRESHOLD: u8 = 180;

/// グローバル閾値二値化: 輝度 < threshold を黒（インク）、それ以外を白とする単純な二値化。
fn global_binarize(gray: &[u8], threshold: u8) -> Vec<u8> {
    gray.iter()
        .map(|&v| if v < threshold { 0 } else { 255 })
        .collect()
}

/// ハイブリッド二値化（#136）: グローバル閾値とSauvola局所閾値の論理和（OR）。
///
/// 背景: 筆ペン（線幅2〜4mm ≒ 300DPIで24〜48px）は SAUVOLA_WINDOW(15px) より太く、
/// 窓内がインクだけで埋まると局所分散が0近くまで落ち Sauvola 閾値が引きずられて
/// ストローク内部を「背景」と誤判定する（穴あき文字になる）。
///
/// 対策: 紙白正規化済み画像に対する固定グローバル閾値（GLOBAL_INK_THRESHOLD）を
/// 追加し、「どちらかがインク判定なら黒」の OR で合成する。
/// - グローバル閾値: 太い濃いストロークの内部を面で確実に拾う（Sauvolaが取りこぼす領域）
/// - Sauvola: 薄い鉛筆・かすれた線の縁など、グローバル閾値では拾えない低コントラスト部を担当
///
/// 結果としてどちらか一方が単独で持つ弱点を他方が補う。
pub(crate) fn binarize_hybrid(gray: &[u8], w: u32, h: u32) -> Vec<u8> {
    let global = global_binarize(gray, GLOBAL_INK_THRESHOLD);
    let sauvola = sauvola_binarize(gray, w, h, SAUVOLA_K, SAUVOLA_WINDOW);
    global
        .iter()
        .zip(sauvola.iter())
        .map(|(&g, &s)| if g == 0 || s == 0 { 0 } else { 255 })
        .collect()
}

/// Integral Imageから矩形領域の合計値を取得
fn rect_sum(integral: &[i64], w: u32, x0: i32, y0: i32, x1: i32, y1: i32) -> i64 {
    let w = w as i32;
    let br = integral[(y1 * w + x1) as usize];
    let tl = if x0 > 0 && y0 > 0 { integral[((y0 - 1) * w + x0 - 1) as usize] } else { 0 };
    let top = if y0 > 0 { integral[((y0 - 1) * w + x1) as usize] } else { 0 };
    let left = if x0 > 0 { integral[(y1 * w + x0 - 1) as usize] } else { 0 };
    br + tl - top - left
}

// ── モルフォロジカル処理 ──

/// 3×3カーネルのErosion（収縮）: 近傍に白(255)があれば白にする
/// 黒領域を収縮させ、孤立黒ノイズを除去する
fn morphological_erode(binary: &[u8], w: u32, h: u32) -> Vec<u8> {
    let n = (w * h) as usize;
    if n == 0 {
        return vec![];
    }
    let mut out = vec![0u8; n];
    for y in 0..h as i32 {
        for x in 0..w as i32 {
            let mut has_white = false;
            'kernel: for dy in -1..=1 {
                for dx in -1..=1 {
                    let nx = x + dx;
                    let ny = y + dy;
                    if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                        // 画像外は白とみなす
                        has_white = true;
                        break 'kernel;
                    }
                    if binary[(ny as u32 * w + nx as u32) as usize] == 255 {
                        has_white = true;
                        break 'kernel;
                    }
                }
            }
            let idx = (y as u32 * w + x as u32) as usize;
            out[idx] = if has_white { 255 } else { 0 };
        }
    }
    out
}

/// 3×3カーネルのDilation（膨張）: 近傍に黒(0)があれば黒にする
/// 黒領域を膨張させ、孤立白ノイズを埋める
fn morphological_dilate(binary: &[u8], w: u32, h: u32) -> Vec<u8> {
    let n = (w * h) as usize;
    if n == 0 {
        return vec![];
    }
    let mut out = vec![255u8; n];
    for y in 0..h as i32 {
        for x in 0..w as i32 {
            let mut has_black = false;
            'kernel: for dy in -1..=1 {
                for dx in -1..=1 {
                    let nx = x + dx;
                    let ny = y + dy;
                    if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                        continue;
                    }
                    if binary[(ny as u32 * w + nx as u32) as usize] == 0 {
                        has_black = true;
                        break 'kernel;
                    }
                }
            }
            let idx = (y as u32 * w + x as u32) as usize;
            out[idx] = if has_black { 0 } else { 255 };
        }
    }
    out
}

// ── vectorizer モジュール向けの公開再エクスポート ──
// cell.rs の内部ヘルパは pub(crate) だが、vectorizer から同一パイプラインで
// 呼びたいので薄いラッパを用意する。
pub(crate) fn rgba_to_gray_pub(img: &RgbaImage) -> Vec<u8> {
    rgba_to_gray(img)
}
pub(crate) fn apply_clahe_pub(gray: &[u8], w: u32, h: u32) -> Vec<u8> {
    apply_clahe(gray, w, h)
}
/// #136: セル二値化経路（vectorizer::binarize_with_quality）向けのハイブリッド二値化。
pub(crate) fn binarize_hybrid_pub(gray: &[u8], w: u32, h: u32) -> Vec<u8> {
    binarize_hybrid(gray, w, h)
}

/// Opening(Erode→Dilate)→Closing(Dilate→Erode)の一連処理
/// Opening: 小さな黒ノイズを除去、Closing: 小さな白ノイズを埋める
pub(crate) fn morphological_open_close(binary: &[u8], w: u32, h: u32) -> Vec<u8> {
    // Opening: Erode → Dilate
    let opened = morphological_dilate(&morphological_erode(binary, w, h), w, h);
    // Closing: Dilate → Erode
    morphological_erode(&morphological_dilate(&opened, w, h), w, h)
}

/// インクブリード補正（#57）: 印刷+スキャンでストロークが肥大した分を 1px erosion で戻す。
///
/// バリデーション前提: 手書きの細画を潰さないよう、erosion で黒ピクセルが 50% 未満に
/// 減ったらストロークが細すぎる（1px幅）と判断して補正を無効化する。
pub(crate) fn compensate_ink_bleed(binary: &[u8], w: u32, h: u32) -> Vec<u8> {
    // binary は Sauvola 出力形式（0=黒, 255=白）
    let before_black = binary.iter().filter(|&&v| v == 0).count();
    if before_black < 8 {
        // ほぼ空白セル: 補正しても無意味
        return binary.to_vec();
    }
    let eroded = morphological_erode(binary, w, h);
    let after_black = eroded.iter().filter(|&&v| v == 0).count();
    if (after_black as f64) / (before_black as f64) < 0.5 {
        // 細すぎるストローク保護: 補正をキャンセル
        return binary.to_vec();
    }
    eroded
}

// ── モアレパターン検出・除去 ──

/// ラプラシアンフィルタで高周波成分を抽出し、分散が閾値以上ならモアレありと判定
fn detect_moire(gray: &[u8], w: u32, h: u32) -> bool {
    if w < 3 || h < 3 {
        return false;
    }
    let w = w as usize;
    let h = h as usize;

    // ラプラシアンカーネル: [[0,-1,0],[-1,4,-1],[0,-1,0]]
    let mut sum: f64 = 0.0;
    let mut sum_sq: f64 = 0.0;
    let count = ((w - 2) * (h - 2)) as f64;

    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let center = gray[y * w + x] as f64;
            let top = gray[(y - 1) * w + x] as f64;
            let bottom = gray[(y + 1) * w + x] as f64;
            let left = gray[y * w + (x - 1)] as f64;
            let right = gray[y * w + (x + 1)] as f64;
            let lap = 4.0 * center - top - bottom - left - right;
            sum += lap;
            sum_sq += lap * lap;
        }
    }

    if count <= 0.0 {
        return false;
    }

    let mean = sum / count;
    let variance = sum_sq / count - mean * mean;
    variance >= 500.0
}

/// 3×3メディアンフィルタ。境界では利用可能なピクセルのみで計算
fn median_filter_3x3(gray: &[u8], w: u32, h: u32) -> Vec<u8> {
    if w == 0 || h == 0 {
        return vec![];
    }
    let w = w as usize;
    let h = h as usize;
    let mut out = vec![0u8; w * h];

    for y in 0..h {
        for x in 0..w {
            let mut neighbors = Vec::with_capacity(9);
            for dy in 0..3usize {
                let ny = y + dy;
                if ny < 1 || ny - 1 >= h {
                    continue;
                }
                let ny = ny - 1;
                for dx in 0..3usize {
                    let nx = x + dx;
                    if nx < 1 || nx - 1 >= w {
                        continue;
                    }
                    let nx = nx - 1;
                    neighbors.push(gray[ny * w + nx]);
                }
            }
            neighbors.sort_unstable();
            out[y * w + x] = neighbors[neighbors.len() / 2];
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── ヘルパー ──

    /// 字の有無（is_empty）と「使わない」欄の書き込み（unused）からスロットを作る
    fn make_slot(cell_index: usize, is_empty: bool, unused: bool) -> SlotResult {
        SlotResult {
            cell_index,
            is_empty,
            black_ratio: if is_empty { 0.0 } else { 0.5 },
            unused_mark: unused,
            unused_ratio: if unused { 0.2 } else { 0.0 },
        }
    }

    // ── インクブリード補正のテスト (#57) ──

    #[test]
    fn compensate_ink_bleed_shrinks_thick_stroke() {
        // 12×12 に 7×7 の太めストロークを置くと erosion で 5×5 (25/49=51%) まで縮小。
        // 50% 以上残るので補正が適用される。
        let w = 12u32;
        let h = 12u32;
        let mut binary = vec![255u8; (w * h) as usize];
        for y in 2..9 {
            for x in 2..9 {
                binary[(y * w + x) as usize] = 0;
            }
        }
        let before_black = binary.iter().filter(|&&v| v == 0).count();
        let out = compensate_ink_bleed(&binary, w, h);
        let after_black = out.iter().filter(|&&v| v == 0).count();
        assert!(after_black < before_black, "太いストロークは erosion で縮小するはず");
        assert_eq!(after_black, 25, "7x7 の 1px erosion 後は 5x5 = 25px");
    }

    #[test]
    fn compensate_ink_bleed_preserves_thin_stroke() {
        // 1px 幅の縦棒は erosion でほぼ消える → 50% ガードで補正キャンセル、原形が維持される
        let w = 9u32;
        let h = 9u32;
        let mut binary = vec![255u8; (w * h) as usize];
        for y in 1..8 {
            binary[(y * w + 4) as usize] = 0;
        }
        let original = binary.clone();
        let out = compensate_ink_bleed(&binary, w, h);
        assert_eq!(out, original, "細すぎるストロークは補正キャンセルで原形保持");
    }

    #[test]
    fn compensate_ink_bleed_ignores_empty_cell() {
        // 空白セル（黒<8）は早期リターンで無変更
        let w = 9u32;
        let h = 9u32;
        let mut binary = vec![255u8; (w * h) as usize];
        binary[0] = 0; // 1ピクセルだけ黒
        let original = binary.clone();
        let out = compensate_ink_bleed(&binary, w, h);
        assert_eq!(out, original, "ほぼ空白のセルは補正しない");
    }

    fn make_uniform_image(w: u32, h: u32, color: Rgba<u8>) -> RgbaImage {
        let mut img = RgbaImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                img.put_pixel(x, y, color);
            }
        }
        img
    }

    // ── judge_adoption: 採用判定（template-spec.md 採用ルール表） ──
    // 引数は (cell_index, 字なし, 「使わない」欄に書き込みあり)

    #[test]
    fn judge_both_written_no_unused_adopts_right() {
        // 候補2つ → 右（I1・後書き）
        let slots = [make_slot(0, false, false), make_slot(1, false, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert_eq!(adopted, vec![1]);
        assert!(excluded.is_empty());
    }

    #[test]
    fn judge_both_written_right_unused_adopts_left() {
        // 右だけ「使わない」 → 候補は左だけ
        let slots = [make_slot(0, false, false), make_slot(1, false, true)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert_eq!(adopted, vec![0]);
        assert_eq!(excluded, vec![1]);
    }

    #[test]
    fn judge_both_written_left_unused_adopts_right() {
        let slots = [make_slot(0, false, true), make_slot(1, false, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert_eq!(adopted, vec![1]);
        assert_eq!(excluded, vec![0]);
    }

    #[test]
    fn judge_both_written_both_unused_adopts_none() {
        // 候補0 → 採用なし。両方とも除外（戻せる）として残る
        let slots = [make_slot(0, false, true), make_slot(1, false, true)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert!(adopted.is_empty());
        assert_eq!(excluded, vec![0, 1]);
    }

    #[test]
    fn judge_left_only_written_adopts_left() {
        let slots = [make_slot(0, false, false), make_slot(1, true, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert_eq!(adopted, vec![0]);
        assert!(excluded.is_empty());
    }

    #[test]
    fn judge_right_only_written_adopts_right() {
        let slots = [make_slot(0, true, false), make_slot(1, false, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert_eq!(adopted, vec![1]);
        assert!(excluded.is_empty());
    }

    #[test]
    fn judge_left_written_unused_right_empty_adopts_none() {
        let slots = [make_slot(0, false, true), make_slot(1, true, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert!(adopted.is_empty());
        assert_eq!(excluded, vec![0]);
    }

    #[test]
    fn judge_unused_mark_without_glyph_is_not_candidate_nor_excluded() {
        // 字なし + 欄に書き込み → 候補なし（除外一覧にも出さない）
        let slots = [make_slot(0, true, true), make_slot(1, true, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert!(adopted.is_empty());
        assert!(excluded.is_empty());
    }

    #[test]
    fn judge_both_empty() {
        let slots = [make_slot(0, true, false), make_slot(1, true, false)];
        let (adopted, excluded, _) = judge_adoption(&slots);
        assert!(adopted.is_empty());
        assert!(excluded.is_empty());
    }

    // ── 「使わない」欄の書き込み判定: 閾値境界 ──

    /// 紙の白 240 の一様な背景（欄の判定領域を含む画像）
    fn paper_image(luma: u8) -> RgbaImage {
        make_uniform_image(400, 200, Rgba([luma, luma, luma, 255]))
    }

    /// 領域 [x0,x1)×[y0,y1) を輝度 v で塗る
    fn paint(img: &mut RgbaImage, x0: u32, y0: u32, x1: u32, y1: u32, v: u8) {
        for y in y0..y1 {
            for x in x0..x1 {
                img.put_pixel(x, y, Rgba([v, v, v, 255]));
            }
        }
    }

    #[test]
    fn unused_ratio_is_zero_for_blank_paper() {
        let img = paper_image(240);
        assert_eq!(unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 10, 10, 110, 40, 240.0), 0.0);
    }

    #[test]
    fn unused_ratio_ignores_paper_wrinkles_and_shadow() {
        // 紙の白 240 に対して輝度 220（相対濃度 約0.08）のムラは書き込みとみなさない
        let mut img = paper_image(240);
        paint(&mut img, 10, 10, 110, 40, 220);
        assert_eq!(unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 10, 10, 110, 40, 240.0), 0.0);
    }

    #[test]
    fn unused_ratio_density_threshold_boundary() {
        // 紙の白 200: 相対濃度 0.25 になる輝度は 150
        let mut img = paper_image(200);
        paint(&mut img, 10, 10, 110, 40, 150); // 相対濃度 0.25 ちょうど → 書き込み
        assert_eq!(unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 10, 10, 110, 40, 200.0), 1.0);
        paint(&mut img, 10, 10, 110, 40, 151); // 0.245 → 書き込みなし
        assert_eq!(unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 10, 10, 110, 40, 200.0), 0.0);
    }

    #[test]
    fn unused_ratio_counts_any_shape_by_area() {
        // 形は問わない: 縦線でも点でも、面積比だけで決まる
        let mut img = paper_image(240);
        paint(&mut img, 50, 10, 53, 40, 30); // 3×30 の縦線 = 90px / (100*30=3000px) = 3%
        let ratio = unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 10, 10, 110, 40, 240.0);
        assert!((ratio - 0.03).abs() < 1e-9, "ratio={ratio}");
        assert!(ratio >= layout::UNUSED_INK_AREA_MIN);
    }

    #[test]
    fn unused_ratio_below_area_min_is_not_a_mark() {
        // 面積比が下限未満の点ノイズ（2×5 = 10px / 3000px ≒ 0.3%）は書き込みとみなさない
        let mut img = paper_image(240);
        paint(&mut img, 50, 10, 52, 15, 30);
        let ratio = unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 10, 10, 110, 40, 240.0);
        assert!(ratio < layout::UNUSED_INK_AREA_MIN, "ratio={ratio}");
    }

    #[test]
    fn unused_ratio_empty_region_is_zero() {
        let img = paper_image(240);
        assert_eq!(unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 50, 50, 50, 60, 240.0), 0.0);
        assert_eq!(unused_region_ratio(&img, &CellFrame::nominal(0, 0, 0), 0, 0, 10, 10, 0.0), 0.0);
    }

    // ── 「使わない」欄の判定: 実際の欄の座標で測る境界値・形・ずれ（#142 テスト観点） ──

    /// 実際の欄（cell 0,0,I0）の判定領域の px 矩形 (x0, y0, x1, y1)。measure_unused_box_ratio と同じ丸め
    fn unused_region_px() -> (u32, u32, u32, u32) {
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let y_mm = mm_y + layout::CELL_SIZE;
        let m = layout::UNUSED_INNER_MARGIN_MM;
        (
            layout::mm_to_px(mm_x + m).round() as u32,
            layout::mm_to_px(y_mm + m).round() as u32,
            layout::mm_to_px(mm_x + layout::CELL_SIZE - m).round() as u32,
            layout::mm_to_px(y_mm + layout::UNUSED_HEIGHT - m).round() as u32,
        )
    }

    /// セル(0,0,I0) の欄を含む、紙の白が一様な 700×700px の画像
    fn unused_page(paper: u8) -> RgbaImage {
        make_uniform_image(700, 700, Rgba([paper, paper, paper, 255]))
    }

    fn measure_page(img: &RgbaImage, paper: f64) -> f64 {
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let frame = frame::locate(img, 0, 0, 0);
        measure_unused_box_ratio(img, &frame, mm_x, mm_y + layout::CELL_SIZE, paper)
    }

    #[test]
    fn unused_box_area_boundary_around_3_percent() {
        // 判定領域の左端から n 列を全高で塗る。面積比が 3% 未満の最大の n は書き込みなし、
        // 3% 以上の最小の n は書き込みあり（合成欄で 2.9% / 3.1% 付近を踏む）
        let (x0, y0, x1, y1) = unused_region_px();
        let w = (x1 - x0) as f64;
        let n_ok = (layout::UNUSED_INK_AREA_MIN * w).ceil() as u32; // 3% 以上になる最小の列数
        let n_ng = n_ok - 1;

        for (n, expect_mark) in [(n_ng, false), (n_ok, true)] {
            let mut img = unused_page(240);
            paint(&mut img, x0, y0, x0 + n, y1, 20);
            let ratio = measure_page(&img, 240.0);
            assert_eq!(
                ratio >= layout::UNUSED_INK_AREA_MIN,
                expect_mark,
                "n={n} ratio={ratio:.4} (下限 {})",
                layout::UNUSED_INK_AREA_MIN
            );
        }
        // 0.029 / 0.031 を直接またぐこと（粒度が粗すぎて境界を踏めていない退行の検知）
        let r_ng = n_ng as f64 / w;
        let r_ok = n_ok as f64 / w;
        assert!(r_ng < 0.03 && r_ng > 0.024, "r_ng={r_ng}");
        assert!(r_ok >= 0.03 && r_ok < 0.037, "r_ok={r_ok}");
    }

    #[test]
    fn unused_box_density_boundary_024_026_on_full_box() {
        // 紙の白 200 で、欄全面を相対濃度 0.24 / 0.26 に塗る（輝度 152 / 148）
        let (x0, y0, x1, y1) = unused_region_px();
        for (luma, expect_mark) in [(152u8, false), (148u8, true)] {
            let mut img = unused_page(200);
            paint(&mut img, x0, y0, x1, y1, luma);
            let ratio = measure_page(&img, 200.0);
            assert_eq!(
                ratio >= layout::UNUSED_INK_AREA_MIN,
                expect_mark,
                "luma={luma} ratio={ratio:.4}"
            );
        }
    }

    #[test]
    fn unused_box_shadow_gradient_is_not_a_mark() {
        // 影: 欄の左から右へ紙の白 240 → 輝度 200（相対濃度 最大 約0.17）の勾配
        let (x0, y0, x1, y1) = unused_region_px();
        let mut img = unused_page(240);
        for x in x0..x1 {
            let t = (x - x0) as f64 / (x1 - x0) as f64;
            let v = (240.0 - 40.0 * t).round() as u8;
            paint(&mut img, x, y0, x + 1, y1, v);
        }
        assert_eq!(measure_page(&img, 240.0), 0.0);
    }

    #[test]
    fn unused_box_wrinkle_lines_are_not_a_mark() {
        // シワ: 紙の白 240 に対し輝度 205（相対濃度 約0.146）の細い筋が数本
        let (x0, y0, x1, _y1) = unused_region_px();
        let mut img = unused_page(240);
        for k in 0..4 {
            let y = y0 + 3 + k * 4;
            paint(&mut img, x0, y, x1, y + 2, 205);
        }
        assert_eq!(measure_page(&img, 240.0), 0.0);
    }

    #[test]
    fn unused_box_light_pencil_boundary() {
        // 薄い鉛筆の太い塗り: 紙の白 230 に対し相対濃度 0.30（輝度 161）は書き込み、
        // 0.20（輝度 184）は書き込みでない（欄全面を塗った場合）
        let (x0, y0, x1, y1) = unused_region_px();
        let mut dark = unused_page(230);
        paint(&mut dark, x0, y0, x1, y1, 161);
        assert!(measure_page(&dark, 230.0) >= layout::UNUSED_INK_AREA_MIN);
        let mut faint = unused_page(230);
        paint(&mut faint, x0, y0, x1, y1, 184);
        assert_eq!(measure_page(&faint, 230.0), 0.0);
    }

    #[test]
    fn unused_box_thin_horizontal_line_is_a_mark() {
        // 細い横線 1 本（幅 0.3mm・欄の端から端まで）は面積比が十分大きい（約 18%）
        let (x0, y0, x1, y1) = unused_region_px();
        let mut img = unused_page(240);
        let t = layout::mm_to_px(0.3).round() as u32;
        let ym = (y0 + y1) / 2;
        paint(&mut img, x0, ym, x1, ym + t, 10);
        let ratio = measure_page(&img, 240.0);
        assert!(ratio >= layout::UNUSED_INK_AREA_MIN, "ratio={ratio}");
    }

    #[test]
    fn unused_box_vertical_stroke_0_5mm_is_a_mark() {
        // ボールペンの縦線（幅 0.5mm・欄の判定領域の全高）も書き込み
        let (x0, y0, x1, y1) = unused_region_px();
        let mut img = unused_page(240);
        let t = layout::mm_to_px(0.5).round() as u32;
        let xm = (x0 + x1) / 2;
        paint(&mut img, xm, y0, xm + t, y1, 10);
        let ratio = measure_page(&img, 240.0);
        assert!(ratio >= layout::UNUSED_INK_AREA_MIN, "ratio={ratio}");
    }

    #[test]
    fn unused_box_dot_size_boundary() {
        // 点: 直径 1.2mm のペン先の点は書き込み、直径 0.5mm の塵は書き込みでない
        let (x0, y0, x1, y1) = unused_region_px();
        let cx = ((x0 + x1) / 2) as f64;
        let cy = ((y0 + y1) / 2) as f64;
        let dot = |diam_mm: f64| {
            let mut img = unused_page(240);
            let r = layout::mm_to_px(diam_mm) / 2.0;
            for y in y0..y1 {
                for x in x0..x1 {
                    let d = ((x as f64 - cx).powi(2) + (y as f64 - cy).powi(2)).sqrt();
                    if d <= r {
                        img.put_pixel(x, y, Rgba([10, 10, 10, 255]));
                    }
                }
            }
            measure_page(&img, 240.0)
        };
        assert!(dot(1.2) >= layout::UNUSED_INK_AREA_MIN, "1.2mm の点");
        assert!(dot(0.5) < layout::UNUSED_INK_AREA_MIN, "0.5mm の塵");
    }

    /// 実際の欄の枠（線幅 FRAME_LINE_WIDTH・公称位置が中心）を、(dx, dy) mm ずらして黒く描く。
    /// template.rs の draw_frame と同じ形（欄そのものと、その上辺を兼ねる黒枠の下辺）
    fn draw_unused_frames_shifted(img: &mut RgbaImage, dx_mm: f64, dy_mm: f64) {
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let half = layout::FRAME_LINE_WIDTH / 2.0;
        let t = layout::mm_to_px(layout::FRAME_LINE_WIDTH).round().max(1.0) as u32;
        for (y_mm, h_mm) in [
            (mm_y, layout::CELL_SIZE),
            (mm_y + layout::CELL_SIZE, layout::UNUSED_HEIGHT),
        ] {
            let x0 = layout::mm_to_px(mm_x + dx_mm - half).round() as u32;
            let y0 = layout::mm_to_px(y_mm + dy_mm - half).round() as u32;
            let x1 = layout::mm_to_px(mm_x + dx_mm + layout::CELL_SIZE + half).round() as u32;
            let y1 = layout::mm_to_px(y_mm + dy_mm + h_mm + half).round() as u32;
            paint(img, x0, y0, x1, y0 + t, 0);
            paint(img, x0, y1 - t, x1, y1, 0);
            paint(img, x0, y0, x0 + t, y1, 0);
            paint(img, x1 - t, y0, x1, y1, 0);
        }
    }

    #[test]
    fn unused_box_frame_shifted_up_to_half_mm_is_not_a_mark() {
        // 台形補正の残差で欄の枠が公称位置から 0.5mm ずれても、枠線を書き込みと誤判定しない
        let step = 0.5;
        for dx in [-step, 0.0, step] {
            for dy in [-step, 0.0, step] {
                let mut img = unused_page(255);
                draw_unused_frames_shifted(&mut img, dx, dy);
                let ratio = measure_page(&img, 255.0);
                assert!(
                    ratio < layout::UNUSED_INK_AREA_MIN,
                    "枠が ({dx},{dy})mm ずれたとき枠線を書き込み判定した: ratio={ratio:.4}"
                );
            }
        }
    }

    // ── 「字あり」判定の外周 5% ──

    #[test]
    fn ink_region_excludes_outer_5_percent_band() {
        // 切り出し 168px 四方。外周 5%（8px）の帯だけにある黒（枠の写り込み想定）は字ありにしない
        let size = layout::mm_to_px(layout::CELL_CROP_SIZE).round() as u32;
        let band = (size as f64 * INK_REGION_MARGIN_RATIO).round() as u32;
        let mut img = make_uniform_image(size, size, Rgba([255, 255, 255, 255]));
        paint(&mut img, 0, 0, band, size, 0); // 左の帯
        paint(&mut img, 0, size - band, size, size, 0); // 下の帯
        // 二値化の縁の滲みで数画素は内側に入りうる。字あり閾値（2%）に対して無視できること
        let ratio = measure_inner_black_ratio(&img, INK_REGION_MARGIN_RATIO);
        assert!(ratio < 0.001, "ratio={ratio}");
    }

    #[test]
    fn ink_region_counts_punctuation_just_inside_the_band() {
        // 枠の隅に書く「、」相当（帯のすぐ内側の 30px 角）は字あり
        let size = layout::mm_to_px(layout::CELL_CROP_SIZE).round() as u32;
        let band = (size as f64 * INK_REGION_MARGIN_RATIO).round() as u32;
        let mut img = make_uniform_image(size, size, Rgba([255, 255, 255, 255]));
        paint(&mut img, band, size - band - 30, band + 30, size - band, 0);
        let ratio = measure_inner_black_ratio(&img, INK_REGION_MARGIN_RATIO);
        assert!(ratio >= 0.02, "ratio={ratio}");
    }

    #[test]
    fn paper_luma_is_mode_of_bright_pixels() {
        let mut img = paper_image(235);
        paint(&mut img, 0, 0, 50, 50, 20); // 手書き（輝度100未満）はモードに数えない
        assert_eq!(estimate_paper_luma(&img), 235.0);
    }

    // ── remove_small_black_components ──

    #[test]
    fn remove_small_components_drops_specks_keeps_strokes() {
        // 20x20 白(255)背景に、2x2 の小スペック(面積4)と 6x6 のブロック(面積36)を置く。
        // MIN_SPECK_AREA=10 未満の小スペックだけ消え、大きいブロックは残るべき。
        let w = 20u32;
        let h = 20u32;
        let mut binary = vec![255u8; (w * h) as usize];
        // スペック: (1,1)..(3,3)
        for y in 1..3 {
            for x in 1..3 {
                binary[(y * w + x) as usize] = 0;
            }
        }
        // ブロック: (10,10)..(16,16)
        for y in 10..16 {
            for x in 10..16 {
                binary[(y * w + x) as usize] = 0;
            }
        }
        remove_small_black_components(&mut binary, w, h, MIN_SPECK_AREA);

        // スペックは消えている
        assert_eq!(binary[(w + 1) as usize], 255, "面積4のスペックは消えるべき");
        // ブロックは残っている
        assert_eq!(binary[(12 * w + 12) as usize], 0, "面積36のブロックは残るべき");
    }

    #[test]
    fn remove_small_components_keeps_thin_stroke() {
        // かすれ細線の代理: 1px 幅・長さ15 の横線（面積15）。MIN_SPECK_AREA=10 では消えないこと。
        // 手書きストロークが断片化しても連結していれば残る、を保証するための回帰テスト。
        let w = 20u32;
        let h = 20u32;
        let mut binary = vec![255u8; (w * h) as usize];
        for x in 2..17 {
            binary[(10 * w + x) as usize] = 0;
        }
        remove_small_black_components(&mut binary, w, h, MIN_SPECK_AREA);
        assert_eq!(binary[(10 * w + 9) as usize], 0, "面積15の細線は残るべき");
    }

    // ── apply_cell_quality_gate（#110: セル品質ゲート） ──

    /// w×h の白バイナリ（255）を作る
    fn white_binary(w: u32, h: u32) -> Vec<u8> {
        vec![255u8; (w * h) as usize]
    }

    /// 矩形領域を黒(0)で塗る
    fn fill_black(binary: &mut [u8], w: u32, x0: u32, y0: u32, x1: u32, y1: u32) {
        for y in y0..y1 {
            for x in x0..x1 {
                binary[(y * w + x) as usize] = 0;
            }
        }
    }

    #[test]
    fn gate_removes_border_touching_thin_line_keeps_stroke() {
        // 境界帯(2px)に接触する細い線（罫線残渣の代理）は除去され、
        // 内側の太いストロークは無傷で残る。needs_review が立つ。
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        // 罫線残渣: y=1..3 の横線（厚み2px ≤ GATE_LINE_MAX_THICKNESS、境界帯に接触）
        fill_black(&mut binary, w, 0, 1, 40, 3);
        // ストローク: 内側の 8x8 ブロック
        fill_black(&mut binary, w, 15, 15, 23, 23);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary[(2 * w + 20) as usize], 255, "境界接触の線残渣は消えるべき");
        assert_eq!(binary[(18 * w + 18) as usize], 0, "内側ストロークは残るべき");
        assert_eq!(q.removed_components, 1);
        assert_eq!(q.kept_components, 1);
        assert!(q.needs_review, "境界接触除去が発生したら要確認");
        assert!((q.ink_ratio - 64.0 / 1600.0).abs() < 1e-9);
    }

    #[test]
    fn gate_removes_corner_l_shaped_residue_by_area_rule() {
        // L字型の枠残渣（bbox は正方形に近いので thin ルールに掛からない）でも、
        // 面積比が保護閾値未満なら境界接触ルールで除去される。
        let w = 100u32;
        let h = 100u32;
        let mut binary = white_binary(w, h);
        // 上辺 + 左辺の L 字（2px厚、腕60px。面積 236/10000 = 2.4% < 4%）
        fill_black(&mut binary, w, 0, 0, 60, 2);
        fill_black(&mut binary, w, 0, 2, 2, 60);
        // 内側ストローク
        fill_black(&mut binary, w, 40, 40, 60, 60);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary[(w + 30) as usize], 255, "L字残渣（横腕）は消えるべき");
        assert_eq!(binary[(30 * w + 1) as usize], 255, "L字残渣（縦腕）は消えるべき");
        assert_eq!(binary[(50 * w + 50) as usize], 0, "内側ストロークは残るべき");
        assert_eq!(q.removed_components, 1);
        assert!(q.needs_review);
    }

    #[test]
    fn gate_protects_overflowing_stroke() {
        // はみ出して書いた字の代理: 境界に接触するが太く面積の大きい成分は
        // 除去されず、needs_review だけ立つ（最悪の退行 = 字が丸ごと消える の安全弁）。
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        // 左境界に接触する 20x30 ブロック（面積 600/1600 = 37.5% ≥ 4%、短辺 20 > 3）
        fill_black(&mut binary, w, 0, 5, 20, 35);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary[(20 * w + 10) as usize], 0, "はみ出しストロークは残るべき");
        assert_eq!(q.removed_components, 0);
        assert_eq!(q.kept_components, 1);
        assert!(q.needs_review, "境界接触ストロークを保護したら要確認");
    }

    #[test]
    fn gate_removes_interior_speck_without_review() {
        // 内側の微小スペック除去（面積フィルタ）は日常動作なので needs_review は立たない
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        // スペック: 2x2（面積4 < MIN_SPECK_AREA）
        fill_black(&mut binary, w, 10, 10, 12, 12);
        // ストローク: 8x8
        fill_black(&mut binary, w, 20, 20, 28, 28);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary[(10 * w + 10) as usize], 255, "微小スペックは消えるべき");
        assert_eq!(binary[(24 * w + 24) as usize], 0, "ストロークは残るべき");
        assert_eq!(q.removed_components, 1);
        assert_eq!(q.kept_components, 1);
        assert!(!q.needs_review, "内側スペック除去だけなら要確認にしない");
    }

    #[test]
    fn gate_flags_zeroed_cell() {
        // 除去の結果、残成分がゼロ化したセルは needs_review（黙って空に倒さない）
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        // 内側の微小スペックのみ（境界非接触）
        fill_black(&mut binary, w, 10, 10, 12, 12);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(q.removed_components, 1);
        assert_eq!(q.kept_components, 0);
        assert!(q.needs_review, "残成分ゼロ化は要確認");
    }

    #[test]
    fn gate_clean_cell_untouched() {
        // 正常セル（内側ストロークのみ）は無変更・要確認なし
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        fill_black(&mut binary, w, 10, 10, 30, 30);
        let original = binary.clone();

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary, original, "正常セルは無変更");
        assert_eq!(q.removed_components, 0);
        assert_eq!(q.kept_components, 1);
        assert!(!q.needs_review);
        assert!((q.ink_ratio - 400.0 / 1600.0).abs() < 1e-9);
    }

    #[test]
    fn gate_empty_input() {
        let mut binary: Vec<u8> = vec![];
        let q = apply_cell_quality_gate(&mut binary, 0, 0);
        assert_eq!(q.removed_components, 0);
        assert_eq!(q.kept_components, 0);
        assert!(!q.needs_review);
    }

    // ── QA境界値テスト（#110） ──

    #[test]
    fn gate_band_boundary_x2_kept_x1_removed() {
        // 帯は外周2px（x<2 が帯内）。最近接画素 x=2 の成分（面積≥10）は帯外で放置、
        // x=1 まで達する同形の成分は帯内接触で除去される。
        let w = 40u32;
        let h = 40u32;

        // x=2..5（最近接 x=2 = 帯外）、面積 3x10=30
        let mut outside = white_binary(w, h);
        fill_black(&mut outside, w, 2, 10, 5, 20);
        let q1 = apply_cell_quality_gate(&mut outside, w, h);
        assert_eq!(outside[(15 * w + 3) as usize], 0, "x=2 の成分は帯外なので残るべき");
        assert_eq!(q1.removed_components, 0);
        assert!(!q1.needs_review);

        // x=1..4（最近接 x=1 = 帯内）、面積 3x10=30（比率1.9% < 4%）
        let mut inside = white_binary(w, h);
        fill_black(&mut inside, w, 1, 10, 4, 20);
        let q2 = apply_cell_quality_gate(&mut inside, w, h);
        assert_eq!(inside[(15 * w + 2) as usize], 255, "x=1 の成分は帯内接触で消えるべき");
        assert_eq!(q2.removed_components, 1);
        assert!(q2.needs_review, "境界接触除去は要確認");
    }

    #[test]
    fn gate_thin_rule_wins_over_big_protection() {
        // is_big（面積比≥4%）でも短辺 ≤ GATE_LINE_MAX_THICKNESS(3) なら線残渣として除去。
        // 短辺4なら保護。優先順位（is_big && !is_line のときだけ保護）を固定する。
        let w = 40u32;
        let h = 40u32;

        // 厚み3・長さ30 の境界接触線: 面積90 (5.6% ≥ 4%) だが短辺3 → 除去
        let mut thin = white_binary(w, h);
        fill_black(&mut thin, w, 0, 0, 30, 3);
        let q1 = apply_cell_quality_gate(&mut thin, w, h);
        assert_eq!(thin[(w + 15) as usize], 255, "短辺3の太幅線は面積が大きくても消えるべき");
        assert_eq!(q1.removed_components, 1);
        assert!(q1.needs_review);

        // 厚み4・長さ25 の境界接触ブロック: 面積100 (6.25%)・短辺4 → 保護
        let mut thick = white_binary(w, h);
        fill_black(&mut thick, w, 0, 0, 25, 4);
        let q2 = apply_cell_quality_gate(&mut thick, w, h);
        assert_eq!(thick[(2 * w + 15) as usize], 0, "短辺4かつ面積比≥4%は保護されるべき");
        assert_eq!(q2.removed_components, 0);
        assert_eq!(q2.kept_components, 1);
        assert!(q2.needs_review, "はみ出しストローク保護は要確認");
    }

    #[test]
    fn gate_area_ratio_exact_4pct_protected_below_removed() {
        // 40x40（総画素1600）: 面積比の保護判定は >= なので、64px（ちょうど4%）は保護、
        // 63px（4%未満）は除去。どちらも短辺 > 3 で thin ルールには掛からない。
        let w = 40u32;
        let h = 40u32;

        // 8x8 = 64px = 4.0% ちょうど、左境界に接触 → 保護
        let mut exact = white_binary(w, h);
        fill_black(&mut exact, w, 0, 10, 8, 18);
        let q1 = apply_cell_quality_gate(&mut exact, w, h);
        assert_eq!(exact[(14 * w + 4) as usize], 0, "面積比ちょうど4%は保護されるべき");
        assert_eq!(q1.removed_components, 0);
        assert!(q1.needs_review);

        // 9x7 = 63px < 4%、左境界に接触 → 除去
        let mut below = white_binary(w, h);
        fill_black(&mut below, w, 0, 10, 9, 17);
        let q2 = apply_cell_quality_gate(&mut below, w, h);
        assert_eq!(below[(13 * w + 4) as usize], 255, "面積比4%未満の境界接触成分は消えるべき");
        assert_eq!(q2.removed_components, 1);
        assert!(q2.needs_review);
    }

    #[test]
    fn gate_interior_area9_removed_area10_kept() {
        // 面積フィルタの境界値: 内側成分は面積9（< MIN_SPECK_AREA=10）で除去、10で残す
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        // 3x3 = 9px の内側スペック
        fill_black(&mut binary, w, 10, 10, 13, 13);
        // 2x5 = 10px の内側成分
        fill_black(&mut binary, w, 20, 20, 22, 25);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary[(11 * w + 11) as usize], 255, "面積9は消えるべき");
        assert_eq!(binary[(22 * w + 21) as usize], 0, "面積10は残るべき");
        assert_eq!(q.removed_components, 1);
        assert_eq!(q.kept_components, 1);
        assert!(!q.needs_review, "面積9の内側スペック除去（0.56% < 1%）は要確認なし");
    }

    #[test]
    fn gate_review_by_removed_area_ratio_threshold() {
        // 条件③単独（境界除去なし・保護なし・ゼロ化なし）: 内側スペックの除去合計が
        // 総画素の 1% を超えたときだけ needs_review（判定は厳密な >）。
        let w = 40u32;
        let h = 40u32;

        // 3x3 スペック ×2 = 18px (1.125% > 1%) + 残る内側ブロック → review
        let mut over = white_binary(w, h);
        fill_black(&mut over, w, 4, 4, 7, 7);
        fill_black(&mut over, w, 30, 4, 33, 7);
        fill_black(&mut over, w, 15, 15, 25, 25);
        let q1 = apply_cell_quality_gate(&mut over, w, h);
        assert_eq!(q1.removed_components, 2);
        assert_eq!(q1.kept_components, 1);
        assert!(q1.needs_review, "除去面積比 1.125% > 1% は要確認");

        // 2x4 スペック ×2 = 16px (ちょうど 1.0%、> でないので発火しない) → review なし
        let mut exact = white_binary(w, h);
        fill_black(&mut exact, w, 4, 4, 6, 8);
        fill_black(&mut exact, w, 30, 4, 32, 8);
        fill_black(&mut exact, w, 15, 15, 25, 25);
        let q2 = apply_cell_quality_gate(&mut exact, w, h);
        assert_eq!(q2.removed_components, 2);
        assert!((q2.removed_area_ratio - 0.01).abs() < 1e-9);
        assert!(!q2.needs_review, "除去面積比ちょうど1%は要確認なし");
    }

    #[test]
    fn gate_border_band_speck_demoted_no_review() {
        // 偽陽性の降格（QA修正B）: 帯内でも面積 < MIN_SPECK_AREA の微小成分は
        // スペック扱いで除去され、それ単独では needs_review を立てない。
        let w = 40u32;
        let h = 40u32;
        let mut binary = white_binary(w, h);
        // 帯内（角）の 2x2 ダスト
        fill_black(&mut binary, w, 0, 0, 2, 2);
        // 残る内側ストローク
        fill_black(&mut binary, w, 15, 15, 25, 25);

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert_eq!(binary[0], 255, "帯内ダストは消えるべき");
        assert_eq!(binary[(20 * w + 20) as usize], 0, "内側ストロークは残るべき");
        assert_eq!(q.removed_components, 1);
        assert_eq!(q.kept_components, 1);
        assert!(!q.needs_review, "帯内ダスト（speck降格）単独では要確認にしない");
    }

    #[test]
    fn gate_degenerate_4x4_zeroed_review_no_panic() {
        // 縮退サイズ（4x4 = 全画素が帯内）でもパニックせず、
        // 微小成分の除去でゼロ化した場合は needs_review が立つ。
        let w = 4u32;
        let h = 4u32;
        let mut binary = white_binary(w, h);
        fill_black(&mut binary, w, 1, 1, 3, 3); // 2x2 = 面積4（speck降格で除去）

        let q = apply_cell_quality_gate(&mut binary, w, h);

        assert!(binary.iter().all(|&v| v == 255), "縮退セルの微小成分は消えるべき");
        assert_eq!(q.removed_components, 1);
        assert_eq!(q.kept_components, 0);
        assert!(q.needs_review, "残成分ゼロ化は要確認");
    }

    #[test]
    fn gate_short_buffer_returns_empty_quality() {
        // binary.len() < w*h の不正入力は CellQuality::empty() を返し、バッファは無変更
        let mut short = vec![0u8; 5];
        let original = short.clone();
        let q = apply_cell_quality_gate(&mut short, 4, 4);
        assert_eq!(short, original, "不正長入力は無変更のはず");
        assert_eq!(q.removed_components, 0);
        assert_eq!(q.kept_components, 0);
        assert_eq!(q.ink_ratio, 0.0);
        assert!(!q.needs_review);
    }

    // ── measure_inner_black_ratio ──

    #[test]
    fn inner_ratio_all_white() {
        let img = make_uniform_image(100, 100, Rgba([255, 255, 255, 255]));
        let ratio = measure_inner_black_ratio(&img, 0.2);
        assert_eq!(ratio, 0.0);
    }

    #[test]
    fn inner_ratio_all_black() {
        // 均一黒画像: Sauvola単独ではコントラストがないため「背景」と誤判定していた
        // （#136 の空洞化バグそのもの: 太い筆ペン線の内部が窓全体インクで埋まるのと同じ状況）。
        // ハイブリッド二値化（#136）はグローバル閾値が輝度0を確実にインク判定するため、
        // 均一黒画像は黒比率1.0（全面インク）になるのが正しい挙動。
        let img = make_uniform_image(100, 100, Rgba([0, 0, 0, 255]));
        let ratio = measure_inner_black_ratio(&img, 0.2);
        assert!((ratio - 1.0).abs() < 0.01, "ratio={ratio} should be ~1.0 (hybrid: global threshold catches uniform ink)");
    }

    #[test]
    fn inner_ratio_tiny_image_no_underflow() {
        // 1x1画像: margin_ratio=0.2 → margin=0, inner=1
        // margin_x(0) >= inner_w(1) は false なので計算される
        // ただし非常に小さい画像でもパニックしないことが重要
        let img = make_uniform_image(1, 1, Rgba([255, 255, 255, 255]));
        let ratio = measure_inner_black_ratio(&img, 0.2);
        assert!(ratio >= 0.0 && ratio <= 1.0);
    }

    #[test]
    fn inner_ratio_zero_size_image() {
        // 0x0画像 → saturating_sub で安全に0.0を返す
        let img = RgbaImage::new(0, 0);
        let ratio = measure_inner_black_ratio(&img, 0.2);
        assert_eq!(ratio, 0.0);
    }

    // ── Sauvola 二値化テスト ──

    #[test]
    fn sauvola_uniform_white() {
        // 均一白画像 → 全白（黒ピクセルなし）
        let w = 50u32;
        let h = 50u32;
        let gray = vec![255u8; (w * h) as usize];
        let binary = sauvola_binarize(&gray, w, h, SAUVOLA_K, SAUVOLA_WINDOW);
        let black_count = binary.iter().filter(|&&v| v == 0).count();
        assert_eq!(black_count, 0, "均一白画像は全白であるべき");
    }

    #[test]
    fn sauvola_uniform_black() {
        // 均一黒画像 → Sauvolaでは均一領域にコントラストがないため全白になる
        // （mean=0, threshold=0, val<threshold は偽）
        // これはSauvola法の正しい挙動: 均一領域は「背景」と判定される
        let w = 50u32;
        let h = 50u32;
        let gray = vec![0u8; (w * h) as usize];
        let binary = sauvola_binarize(&gray, w, h, SAUVOLA_K, SAUVOLA_WINDOW);
        let black_count = binary.iter().filter(|&&v| v == 0).count();
        assert_eq!(black_count, 0, "均一黒画像はSauvolaでは全白（コントラストなし）");
    }

    #[test]
    fn sauvola_detects_text_on_both_halves() {
        // 左半分が暗い背景(100) + 暗い文字(30)、右半分が明るい背景(230) + 暗い文字(30)
        // Sauvolaの本領: 両方の「文字」部分を黒として検出する
        let w = 100u32;
        let h = 50u32;
        let mut gray = vec![0u8; (w * h) as usize];

        for y in 0..h {
            for x in 0..w {
                let idx = (y * w + x) as usize;
                if x < 50 {
                    // 左半分: 暗い背景
                    gray[idx] = 100;
                } else {
                    // 右半分: 明るい背景
                    gray[idx] = 230;
                }
            }
        }

        // 左半分に「文字」（暗いピクセル）を配置
        for y in 20..30 {
            for x in 20..30 {
                gray[(y * w + x) as usize] = 30;
            }
        }

        // 右半分に「文字」（暗いピクセル）を配置
        for y in 20..30 {
            for x in 70..80 {
                gray[(y * w + x) as usize] = 30;
            }
        }

        let binary = sauvola_binarize(&gray, w, h, SAUVOLA_K, SAUVOLA_WINDOW);

        // 左半分の文字領域に黒ピクセルがある
        let left_text_black = (20..30u32).flat_map(|y| (20..30u32).map(move |x| (y, x)))
            .filter(|&(y, x)| binary[(y * w + x) as usize] == 0)
            .count();

        // 右半分の文字領域に黒ピクセルがある
        let right_text_black = (20..30u32).flat_map(|y| (70..80u32).map(move |x| (y, x)))
            .filter(|&(y, x)| binary[(y * w + x) as usize] == 0)
            .count();

        assert!(left_text_black > 50, "左半分の文字を検出すべき（検出={left_text_black}/100）");
        assert!(right_text_black > 50, "右半分の文字を検出すべき（検出={right_text_black}/100）");
    }

    #[test]
    fn sauvola_empty_image() {
        // 0x0画像 → 空のVecを返す
        let binary = sauvola_binarize(&[], 0, 0, SAUVOLA_K, SAUVOLA_WINDOW);
        assert!(binary.is_empty());
    }

    // ── ハイブリッド二値化テスト（#136） ──

    #[test]
    fn hybrid_fills_thick_stroke_that_sauvola_hollows() {
        // 60×60白背景に30×30の塗り黒矩形（太い筆ペンストロークを模す）。
        // 矩形はSAUVOLA_WINDOW(15px)よりずっと太いので、内部深く（境界からwindow半径7px
        // 以上離れた領域）はSauvola単独だと局所コントラストがゼロになり「背景」と誤判定される
        // （#136 の空洞化バグそのもの）。ハイブリッドはグローバル閾値がこれを救う。
        let w = 60u32;
        let h = 60u32;
        let mut gray = vec![255u8; (w * h) as usize];
        for y in 15..45u32 {
            for x in 15..45u32 {
                gray[(y * w + x) as usize] = 0;
            }
        }

        let sauvola_only = sauvola_binarize(&gray, w, h, SAUVOLA_K, SAUVOLA_WINDOW);
        let hybrid = binarize_hybrid(&gray, w, h);

        // 矩形の中心付近（境界から10px以上内側、window半径7pxより余裕を持たせる）
        let interior: Vec<(u32, u32)> = (22..38u32)
            .flat_map(|y| (22..38u32).map(move |x| (x, y)))
            .collect();

        let sauvola_interior_white = interior
            .iter()
            .filter(|&&(x, y)| sauvola_only[(y * w + x) as usize] == 255)
            .count();
        assert!(
            sauvola_interior_white > 0,
            "前提確認: Sauvola単独では太い矩形の内部に空洞（白）が生じるはず（実際={sauvola_interior_white}）"
        );

        let hybrid_interior_white = interior
            .iter()
            .filter(|&&(x, y)| hybrid[(y * w + x) as usize] == 255)
            .count();
        assert_eq!(
            hybrid_interior_white, 0,
            "ハイブリッドでは太い矩形の内部に空洞があってはならない（白={hybrid_interior_white}/{}）",
            interior.len()
        );
    }

    #[test]
    fn hybrid_preserves_counter_inside_thick_ring() {
        // 60×60白背景に太い黒枠（幅10px）のリング（「ロ」のような字形を模す）。
        // 内側の白い穴（カウンター）がハイブリッドのグローバル閾値ORで塗り潰されないことを確認する。
        let w = 60u32;
        let h = 60u32;
        let mut gray = vec![255u8; (w * h) as usize];
        // 外側の黒矩形（10,10)-(50,50)
        for y in 10..50u32 {
            for x in 10..50u32 {
                gray[(y * w + x) as usize] = 0;
            }
        }
        // 内側の白い穴（20,20)-(40,40) を掘る → 壁厚10px
        for y in 20..40u32 {
            for x in 20..40u32 {
                gray[(y * w + x) as usize] = 255;
            }
        }

        let hybrid = binarize_hybrid(&gray, w, h);

        // カウンター内部（穴の境界からさらに2px内側を見て、morphology前の生二値化で判定）
        let counter: Vec<(u32, u32)> = (22..38u32)
            .flat_map(|y| (22..38u32).map(move |x| (x, y)))
            .collect();
        let counter_black = counter
            .iter()
            .filter(|&&(x, y)| hybrid[(y * w + x) as usize] == 0)
            .count();
        assert_eq!(
            counter_black, 0,
            "カウンター（内側の白）がハイブリッド二値化で塗り潰されてはならない（黒={counter_black}/{}）",
            counter.len()
        );

        // 外壁（太い黒輪郭）自体は空洞化せず黒のままであることも併せて確認
        let wall_center = (15u32, 30u32); // 壁の中央付近（x∈[10,20)の中心）
        assert_eq!(
            hybrid[(wall_center.1 * w + wall_center.0) as usize],
            0,
            "太い外壁の内部が空洞化してはならない"
        );
    }

    #[test]
    fn hybrid_still_detects_faint_line_via_sauvola_when_below_global_threshold() {
        // グローバル閾値(180)には届かない薄い低コントラスト線（輝度185、背景255）を、
        // Sauvola側の局所判定が従来どおり検出できることを確認する。
        // #136 でグローバル閾値を追加しても、薄い鉛筆・かすれの縁の検出はSauvolaが担い続ける
        // という設計方針（OR合成であって置き換えではない）を保証する回帰テスト。
        let w = 60u32;
        let h = 60u32;
        let mut gray = vec![255u8; (w * h) as usize];
        // 中央に10×10の薄い線パッチ（輝度185、GLOBAL_INK_THRESHOLD=180未満ではない）
        for y in 25..35u32 {
            for x in 25..35u32 {
                gray[(y * w + x) as usize] = 185;
            }
        }
        // グローバル閾値単独ではこのパッチを拾えないことを確認（前提: 185 >= GLOBAL_INK_THRESHOLD）
        let global_only = global_binarize(&gray, GLOBAL_INK_THRESHOLD);
        let patch_center = (30u32, 30u32);
        assert_eq!(
            global_only[(patch_center.1 * w + patch_center.0) as usize],
            255,
            "前提確認: グローバル閾値単独では輝度185のパッチは白のまま"
        );

        // Sauvola単独では局所コントラスト（周囲255 vs パッチ185）により黒判定できることを確認
        let sauvola_only = sauvola_binarize(&gray, w, h, SAUVOLA_K, SAUVOLA_WINDOW);
        assert_eq!(
            sauvola_only[(patch_center.1 * w + patch_center.0) as usize],
            0,
            "前提確認: Sauvolaは局所コントラストで薄いパッチを検出できるはず"
        );

        // ハイブリッドでもSauvola側の判定によりパッチが検出される
        let hybrid = binarize_hybrid(&gray, w, h);
        assert_eq!(
            hybrid[(patch_center.1 * w + patch_center.0) as usize],
            0,
            "ハイブリッドでもSauvola経路で薄いパッチが検出されるべき"
        );
    }

    #[test]
    fn rect_sum_single_pixel_at_origin() {
        // 3x3画像: 全ピクセル値1のIntegral Image
        // sum = [[1,2,3],[2,4,6],[3,6,9]]
        let integral: Vec<i64> = vec![1, 2, 3, 2, 4, 6, 3, 6, 9];
        // (0,0)〜(0,0)の1ピクセル = 1
        assert_eq!(rect_sum(&integral, 3, 0, 0, 0, 0), 1);
        // (0,0)〜(2,2)の全体 = 9
        assert_eq!(rect_sum(&integral, 3, 0, 0, 2, 2), 9);
        // (1,1)〜(2,2)の右下4ピクセル = 4
        assert_eq!(rect_sum(&integral, 3, 1, 1, 2, 2), 4);
    }

    // ── モルフォロジカル処理テスト ──

    #[test]
    fn erode_removes_isolated_black_pixel() {
        // 白背景に孤立1pxの黒点 → Erodeで消える
        let w = 5u32;
        let h = 5u32;
        let mut binary = vec![255u8; (w * h) as usize];
        binary[(2 * w + 2) as usize] = 0; // 中央に黒1px
        let result = morphological_erode(&binary, w, h);
        // 孤立黒点は周囲が白なので白に変わる
        assert_eq!(result[(2 * w + 2) as usize], 255, "孤立黒点がErodeで消えるべき");
        // 全体が白であること
        assert!(result.iter().all(|&v| v == 255), "全ピクセルが白であるべき");
    }

    #[test]
    fn dilate_removes_isolated_white_pixel() {
        // 黒背景に孤立1pxの白点 → Dilateで消える
        let w = 5u32;
        let h = 5u32;
        let mut binary = vec![0u8; (w * h) as usize];
        binary[(2 * w + 2) as usize] = 255; // 中央に白1px
        let result = morphological_dilate(&binary, w, h);
        // 孤立白点は周囲が黒なので黒に変わる
        assert_eq!(result[(2 * w + 2) as usize], 0, "孤立白点がDilateで消えるべき");
        // 全体が黒であること
        assert!(result.iter().all(|&v| v == 0), "全ピクセルが黒であるべき");
    }

    #[test]
    fn open_close_removes_noise_preserves_stroke() {
        // 白背景に太いストローク（3×3黒ブロック）+ 孤立黒ノイズ1px
        let w = 10u32;
        let h = 10u32;
        let mut binary = vec![255u8; (w * h) as usize];

        // 3×3の黒ブロック（太いストローク）を (3,3)-(5,5) に配置
        for y in 3..6u32 {
            for x in 3..6u32 {
                binary[(y * w + x) as usize] = 0;
            }
        }
        // 孤立黒ノイズ1px を (0,0) に配置
        binary[0] = 0;

        let result = morphological_open_close(&binary, w, h);

        // 孤立ノイズは消えるべき
        assert_eq!(result[0], 255, "孤立黒ノイズがOpeningで消えるべき");

        // 太いストロークの中心は保持されるべき
        assert_eq!(result[(4 * w + 4) as usize], 0, "ストローク中心は保持されるべき");
    }

    #[test]
    fn morphological_empty_image() {
        // 0x0画像 → 空のVecを返す
        assert!(morphological_erode(&[], 0, 0).is_empty());
        assert!(morphological_dilate(&[], 0, 0).is_empty());
        assert!(morphological_open_close(&[], 0, 0).is_empty());
    }

    // ── CLAHE テスト ──

    #[test]
    fn clahe_uniform_image() {
        // 均一画像（全ピクセル128）→ 出力も均一
        let w = 64u32;
        let h = 64u32;
        let gray = vec![128u8; (w * h) as usize];
        let result = apply_clahe(&gray, w, h);
        assert_eq!(result.len(), (w * h) as usize);
        let first = result[0];
        assert!(result.iter().all(|&v| v == first), "均一画像のCLAHE出力は均一であるべき");
    }

    #[test]
    fn clahe_preserves_dimensions() {
        // 入出力のサイズが同じ
        let w = 80u32;
        let h = 60u32;
        let gray: Vec<u8> = (0..(w * h)).map(|i| (i % 256) as u8).collect();
        let result = apply_clahe(&gray, w, h);
        assert_eq!(result.len(), gray.len(), "CLAHE出力サイズが入力と一致すべき");
    }

    #[test]
    fn clahe_improves_contrast() {
        // 低コントラスト画像（128±10）→ ダイナミックレンジが広がる
        let w = 64u32;
        let h = 64u32;
        let gray: Vec<u8> = (0..(w * h))
            .map(|i| (118 + (i % 21)) as u8) // 118..=138
            .collect();
        let input_min = *gray.iter().min().unwrap();
        let input_max = *gray.iter().max().unwrap();
        let input_range = input_max - input_min; // 20

        let result = apply_clahe(&gray, w, h);
        let output_min = *result.iter().min().unwrap();
        let output_max = *result.iter().max().unwrap();
        let output_range = output_max - output_min;

        assert!(
            output_range > input_range,
            "CLAHEでダイナミックレンジが広がるべき: input={input_range}, output={output_range}"
        );
    }

    #[test]
    fn clahe_tiny_image() {
        // タイルサイズが0になるような極小画像でパニックしないこと
        let gray = vec![128u8; 9]; // 3x3
        let result = apply_clahe(&gray, 3, 3);
        assert_eq!(result.len(), 9);

        // 0x0
        let result = apply_clahe(&[], 0, 0);
        assert!(result.is_empty());

        // 1x1
        let result = apply_clahe(&[200], 1, 1);
        assert_eq!(result.len(), 1);
    }

    // ── モアレ検出・除去テスト ──

    #[test]
    fn detect_moire_uniform() {
        // 均一画像はモアレなし
        let w = 64u32;
        let h = 64u32;
        let gray = vec![128u8; (w * h) as usize];
        assert!(!detect_moire(&gray, w, h), "均一画像はモアレなしであるべき");
    }

    #[test]
    fn detect_moire_stripe_pattern() {
        // 縞模様画像はモアレあり判定
        let w = 64u32;
        let h = 64u32;
        let gray: Vec<u8> = (0..(w * h))
            .map(|i| {
                let x = i % w;
                if x % 2 == 0 { 0 } else { 255 }
            })
            .collect();
        assert!(detect_moire(&gray, w, h), "縞模様画像はモアレありであるべき");
    }

    #[test]
    fn median_filter_removes_salt_pepper() {
        // ソルト&ペッパーノイズをメディアンフィルタが除去
        let w = 8u32;
        let h = 8u32;
        let mut gray = vec![128u8; (w * h) as usize];
        // ノイズを注入（内側のピクセル）
        gray[(3 * w + 3) as usize] = 255; // salt
        gray[(4 * w + 4) as usize] = 0;   // pepper

        let result = median_filter_3x3(&gray, w, h);
        assert_eq!(result.len(), (w * h) as usize);
        // ノイズが除去され、周囲と同じ値（128）になるべき
        assert_eq!(result[(3 * w + 3) as usize], 128, "ソルトノイズが除去されるべき");
        assert_eq!(result[(4 * w + 4) as usize], 128, "ペッパーノイズが除去されるべき");
    }

    #[test]
    fn median_filter_empty() {
        // 空画像で空Vec
        let result = median_filter_3x3(&[], 0, 0);
        assert!(result.is_empty(), "空画像は空Vecを返すべき");
    }

    // ── 黒枠への吸着（#143） ──

    use crate::frame::tests::{draw_frames, page as frame_page};

    /// 公称の字の領域（crop）の中央に、一辺 4mm の黒い四角（字の代わり）を描く。
    /// 枠が (dx,dy) px ずれているなら、字も同じだけずれている
    fn draw_glyph_block(img: &mut RgbaImage, dx: i32, dy: i32) {
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let cx = layout::mm_to_px(mm_x + layout::CELL_SIZE / 2.0).round() as i32 + dx;
        let cy = layout::mm_to_px(mm_y + layout::CELL_SIZE / 2.0).round() as i32 + dy;
        let h = layout::mm_to_px(2.0).round() as i32;
        for y in (cy - h)..(cy + h) {
            for x in (cx - h)..(cx + h) {
                img.put_pixel(x as u32, y as u32, Rgba([0, 0, 0, 255]));
            }
        }
    }

    fn black_bbox(img: &RgbaImage) -> Option<(u32, u32, u32, u32)> {
        let (mut x0, mut y0, mut x1, mut y1) = (u32::MAX, u32::MAX, 0, 0);
        let mut any = false;
        for (x, y, p) in img.enumerate_pixels() {
            if p[0] < 128 {
                any = true;
                x0 = x0.min(x);
                y0 = y0.min(y);
                x1 = x1.max(x);
                y1 = y1.max(y);
            }
        }
        any.then_some((x0, y0, x1, y1))
    }

    #[test]
    fn crop_follows_frame_and_contains_no_frame_line() {
        // 枠が 1mm（約 12px）ずれていても、crop の中に枠線は写らず、字は同じ位置（crop 中央）に来る
        for (dx, dy) in [(0, 0), (12, -10), (-12, 12), (9, 9)] {
            let mut img = frame_page();
            draw_frames(&mut img, dx as f64, dy as f64, 0.0);
            draw_glyph_block(&mut img, dx, dy);
            let crop = extract_cell_image_raw(&img, 0, 0, 0);
            let (x0, y0, x1, y1) = black_bbox(&crop).expect("字が写る");
            let n = crop.width();
            // 黒いのは字だけ（枠線が写っていれば bbox は crop の縁に届く）
            assert!(x0 > 10 && y0 > 10 && x1 < n - 10 && y1 < n - 10, "枠が写り込んだ ({dx},{dy}): {x0},{y0},{x1},{y1} / {n}");
            // 字の中心は crop の中心から 1px 以内（吸着で位置が合う）
            let cx = (x0 + x1) as f64 / 2.0;
            let cy = (y0 + y1) as f64 / 2.0;
            assert!((cx - n as f64 / 2.0).abs() <= 2.0 && (cy - n as f64 / 2.0).abs() <= 2.0, "字がずれた ({dx},{dy}): ({cx},{cy}) / {n}");
        }
    }

    #[test]
    fn crop_keeps_glyph_at_outer_edge_of_frame() {
        // 枠の内縁ぎりぎりまで書いた字（外周）が、枠が 1mm ずれていても切れない
        let mut img = frame_page();
        draw_frames(&mut img, 11.0, 11.0, 0.0);
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        // 枠の内縁（公称 +0.2mm）の 0.1mm 内側から 2mm 角
        let x0 = layout::mm_to_px(mm_x + 0.3).round() as u32 + 11;
        let y0 = layout::mm_to_px(mm_y + 0.3).round() as u32 + 11;
        let side = layout::mm_to_px(2.0).round() as u32;
        paint(&mut img, x0, y0, x0 + side, y0 + side, 0);
        let crop = extract_cell_image_raw(&img, 0, 0, 0);
        // 左上隅の字は crop の左上寄り（枠の内縁から 0.1mm 内側 = crop 内で約 1px 内側）にあり、欠けない
        let (bx0, by0, bx1, by1) = black_bbox(&crop).expect("外周の字が写る");
        assert!(bx0 <= 3 && by0 <= 3, "外周の字が切れた: {bx0},{by0}");
        assert!(bx1 - bx0 + 1 >= side - 2 && by1 - by0 + 1 >= side - 2, "字が欠けた: {bx0},{by0},{bx1},{by1}");
    }

    #[test]
    fn unused_box_follows_frame_shifted_one_mm_diagonally() {
        // 全体補正の残差 1mm（斜め）で欄の枠が動いても、吸着して枠線を書き込みと誤判定しない
        // （内寄せ 0.7mm の頃は約 0.5mm が限界だった）
        for (dx, dy) in [(12.0, 12.0), (-12.0, -12.0), (12.0, -12.0), (-12.0, 12.0)] {
            let mut img = frame_page();
            draw_frames(&mut img, dx, dy, 0.0);
            let ratio = measure_page(&img, 255.0);
            assert!(ratio < layout::UNUSED_INK_AREA_MIN, "({dx},{dy}) ratio={ratio:.4}");
        }
    }

    #[test]
    fn unused_box_mark_still_detected_when_frame_shifted() {
        // 枠がずれていても、欄の中の本物の書き込み（横線）は書き込みとして読める
        let mut img = frame_page();
        draw_frames(&mut img, 10.0, 10.0, 0.0);
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let yc = layout::mm_to_px(mm_y + layout::CELL_SIZE + layout::UNUSED_HEIGHT / 2.0).round() as u32 + 10;
        let x0 = layout::mm_to_px(mm_x + 1.5).round() as u32 + 10;
        let x1 = layout::mm_to_px(mm_x + layout::CELL_SIZE - 1.5).round() as u32 + 10;
        paint(&mut img, x0, yc, x1, yc + 4, 0);
        let ratio = measure_page(&img, 255.0);
        assert!(ratio >= layout::UNUSED_INK_AREA_MIN, "ratio={ratio:.4}");
    }

    #[test]
    fn frame_fragment_does_not_become_glyph_but_orthogonal_stroke_stays() {
        // 枠の残り（枠に沿う細い線）は、吸着後の crop ではセルの縁に出る。品質ゲートが落とす。
        // 枠に直交して縁へ届く本物の線（字の払い）は残る
        let mut img = frame_page();
        draw_frames(&mut img, 8.0, -9.0, 0.0);
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let sx = layout::mm_to_px(mm_x + layout::CELL_SIZE / 2.0).round() as u32 + 8;
        let top = layout::mm_to_px(mm_y + 0.2).round() as u32 - 9; // 枠の内縁から縦に下りる線
        let bottom = layout::mm_to_px(mm_y + 10.0).round() as u32 - 9;
        // 太さ 14px・長さ約 10mm の縦画（上辺から下りる。品質ゲートの「はみ出した字の保護」
        // 面積比 4% 以上を満たす太い画。細く短い切れ端はゲートが落とす）
        paint(&mut img, sx, top, sx + 14, bottom, 0);
        let crop = extract_cell_image_raw(&img, 0, 0, 0);
        let (bin, _q) = crate::vectorizer::binarize_with_quality(&crop);
        let black = bin.iter().filter(|&&v| v == 0).count();
        assert!(black > 200, "直交して縁に届く縦画が残る: black={black}");
        // 左右の縁（外周 2px）に枠線は残らない
        let w = crop.width() as usize;
        let h = crop.height() as usize;
        let mut edge_black = 0;
        for y in 0..h {
            for x in [0usize, 1, w - 2, w - 1] {
                if bin[y * w + x] == 0 {
                    edge_black += 1;
                }
            }
        }
        assert_eq!(edge_black, 0, "左右の縁に枠の切れ端が残った");
    }
}
