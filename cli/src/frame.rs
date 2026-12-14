// セルごとの黒枠の吸着（#143）
//
// 全体の補正（台形補正+TPS、pipeline.rs）の精度は ±1〜2mm 程度でよいとし、各セルが自分の黒枠
// （マスの外枠と「使わない」欄の下辺）の位置を局所的に検出して、そこへ吸着してから枠の内側を
// 切り出す。ページ全体の補正残差・カール・紙の歪みがあっても、字の領域と「使わない」欄の判定領域が
// 枠に追従する（枠の切れ端がグリフに混ざらない、外周の字が切れない）。
//
// 検出は列（行）ごとの「暗い連続（枠の線幅ぶん）」の位置の中央値と直線フィットで行う。枠の線は
// セルの全幅にわたるので、手書きの字（一部の列にしか無い）に引きずられない。上下左右の4本から
// 4隅を求め、公称のマスの矩形を 4隅の四角形へ双線形に写す。回転・拡縮・直交性のずれ（台形補正の
// 残差）もこの写像が吸収する。

use image::RgbaImage;

use crate::layout;

/// 検出する窓の半幅（mm）。公称の枠位置の前後これだけを探す。マス同士の隙間（2mm）の
/// 隣の枠線を拾わないよう、隙間の 2/3 未満に留める
const SEARCH_WINDOW_MM: f64 = 1.3;
/// 「使わない」欄の下辺は、マスの下辺から 3mm しか離れていないので窓をさらに狭くする
const UNUSED_SEARCH_WINDOW_MM: f64 = 0.9;
/// 暗い画素とみなす輝度（紙白正規化・罫線残骸除去の後は紙が 255 付近）
const DARK_LUMA: f64 = 160.0;
/// 枠の線とみなす暗い連続の長さの範囲（px）。線幅 0.4mm = 約 5px に、滲み・ぼけの幅を持たせる。
/// 上限を線幅の 1.7 倍弱に絞るのは、枠に付いた残渣・手書きの画が線に連なって太く見える列を
/// 外し、検出の位置が引きずられないようにするため
const RUN_MIN_PX: usize = 2;
const RUN_MAX_PX: usize = 8;
/// 線の両端から外す長さ（mm）。隅で直交する線の画素を拾わない
const END_TRIM_MM: f64 = 1.0;
/// 検出に必要な「線が見つかった列（行）」の割合の下限
const MIN_COVERAGE: f64 = 0.35;
/// 直線フィットで外れ値とみなす残差（px）
const OUTLIER_PX: f64 = 3.0;
/// 最初の絞り込み（中央値からの距離）の幅は OUTLIER_PX の何倍か。直線の傾き（上限 MAX_SLOPE ≒ 14mm で
/// 約 9px のずれ）を許す粗い窓で、ここで明らかな外れ値を落としてから最小二乗を当てる
const INITIAL_WINDOW_FACTOR: f64 = 3.0;
/// 傾きの上限（約 3 度）。これを超えるフィットは採らない
const MAX_SLOPE: f64 = 0.05;
/// 「使わない」欄の下辺が、マスの下辺から公称 3mm の位置からこれ以上ずれていれば誤検出とみなす（mm）
const UNUSED_CONSISTENCY_MM: f64 = 0.4;

/// 位置 = a + b × 沿う座標（絶対 px）の直線
#[derive(Debug, Clone, Copy)]
struct Line {
    a: f64,
    b: f64,
}

impl Line {
    fn at(&self, t: f64) -> f64 {
        self.a + self.b * t
    }
    /// 公称の位置 `nom` の線を、`other`（公称 `other_nom`）の見つけたずれ・傾きで置き換えた線
    fn shifted_like(other: &Line, nom: f64, other_nom: f64) -> Line {
        Line { a: other.a + (nom - other_nom), b: other.b }
    }
}

/// セルの黒枠（線の中心）の 4 隅と、「使わない」欄の下辺の 2 隅。ページ画像の px 座標
#[derive(Debug, Clone, Copy)]
pub struct CellFrame {
    /// 公称の枠の左上（px）と、公称の一辺・欄の高さ（px）
    nom_x: f64,
    nom_y: f64,
    cell_px: f64,
    unused_px: f64,
    tl: (f64, f64),
    tr: (f64, f64),
    bl: (f64, f64),
    br: (f64, f64),
    ul: (f64, f64),
    ur: (f64, f64),
}

fn bilerp(
    p00: (f64, f64),
    p10: (f64, f64),
    p01: (f64, f64),
    p11: (f64, f64),
    s: f64,
    t: f64,
) -> (f64, f64) {
    let x = (1.0 - s) * (1.0 - t) * p00.0 + s * (1.0 - t) * p10.0 + (1.0 - s) * t * p01.0 + s * t * p11.0;
    let y = (1.0 - s) * (1.0 - t) * p00.1 + s * (1.0 - t) * p10.1 + (1.0 - s) * t * p01.1 + s * t * p11.1;
    (x, y)
}

impl CellFrame {
    /// 検出なしの恒等（公称位置そのまま）の枠
    pub fn nominal(row: usize, col: usize, cell_index: usize) -> CellFrame {
        let (mm_x, mm_y) = layout::get_cell_position(row, col, cell_index);
        let x0 = layout::mm_to_px(mm_x);
        let y0 = layout::mm_to_px(mm_y);
        let x1 = layout::mm_to_px(mm_x + layout::CELL_SIZE);
        let y1 = layout::mm_to_px(mm_y + layout::CELL_SIZE);
        let y2 = layout::mm_to_px(mm_y + layout::CELL_SIZE + layout::UNUSED_HEIGHT);
        CellFrame {
            nom_x: x0,
            nom_y: y0,
            cell_px: x1 - x0,
            unused_px: y2 - y1,
            tl: (x0, y0),
            tr: (x1, y0),
            bl: (x0, y1),
            br: (x1, y1),
            ul: (x0, y2),
            ur: (x1, y2),
        }
    }

    /// 公称座標（ページ px。公称の枠・欄の位置に対する座標）→ 実際の画像の px 座標。
    /// 枠が公称どおりなら恒等。枠の上辺〜下辺はマスの 4 隅、下辺〜欄の下辺は欄の 2 隅へ双線形に写す
    pub fn map(&self, x: f64, y: f64) -> (f64, f64) {
        let s = (x - self.nom_x) / self.cell_px;
        let t = (y - self.nom_y) / self.cell_px;
        if t <= 1.0 {
            bilerp(self.tl, self.tr, self.bl, self.br, s, t)
        } else {
            let t2 = (t - 1.0) * self.cell_px / self.unused_px;
            bilerp(self.bl, self.br, self.ul, self.ur, s, t2)
        }
    }

    /// 検出が公称からずれた最大量（px）。テスト用
    #[cfg(test)]
    pub fn max_shift_px(&self) -> f64 {
        let n = CellFrame {
            tl: (self.nom_x, self.nom_y),
            tr: (self.nom_x + self.cell_px, self.nom_y),
            bl: (self.nom_x, self.nom_y + self.cell_px),
            br: (self.nom_x + self.cell_px, self.nom_y + self.cell_px),
            ul: (self.nom_x, self.nom_y + self.cell_px + self.unused_px),
            ur: (self.nom_x + self.cell_px, self.nom_y + self.cell_px + self.unused_px),
            ..*self
        };
        [(self.tl, n.tl), (self.tr, n.tr), (self.bl, n.bl), (self.br, n.br), (self.ul, n.ul), (self.ur, n.ur)]
            .iter()
            .map(|(a, b)| ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt())
            .fold(0.0, f64::max)
    }
}

fn luma(img: &RgbaImage, x: i64, y: i64) -> f64 {
    if x < 0 || y < 0 || x >= img.width() as i64 || y >= img.height() as i64 {
        return 255.0;
    }
    let p = img.get_pixel(x as u32, y as u32);
    p[0] as f64 * 0.299 + p[1] as f64 * 0.587 + p[2] as f64 * 0.114
}

/// 最小二乗の直線 pos = a + b·t。外れ値を落として 3 回当て直す
fn fit_line(samples: &[(f64, f64)]) -> Option<(Line, usize)> {
    if samples.len() < 4 {
        return None;
    }
    let mut sorted: Vec<f64> = samples.iter().map(|s| s.1).collect();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let med = sorted[sorted.len() / 2];
    // 最初は中央値から ±(外れ値幅+傾きぶんの余裕) に入るものだけ
    let mut line = Line { a: med, b: 0.0 };
    let mut keep: Vec<(f64, f64)> = samples
        .iter()
        .copied()
        .filter(|s| (s.1 - med).abs() <= OUTLIER_PX * INITIAL_WINDOW_FACTOR)
        .collect();
    for _ in 0..3 {
        if keep.len() < 4 {
            return None;
        }
        let n = keep.len() as f64;
        let mt = keep.iter().map(|s| s.0).sum::<f64>() / n;
        let mp = keep.iter().map(|s| s.1).sum::<f64>() / n;
        let sxx: f64 = keep.iter().map(|s| (s.0 - mt).powi(2)).sum();
        let sxy: f64 = keep.iter().map(|s| (s.0 - mt) * (s.1 - mp)).sum();
        let b = if sxx > 0.0 { sxy / sxx } else { 0.0 };
        line = Line { a: mp - b * mt, b };
        keep = samples
            .iter()
            .copied()
            .filter(|s| (s.1 - line.at(s.0)).abs() <= OUTLIER_PX)
            .collect();
    }
    if keep.len() < 4 || line.b.abs() > MAX_SLOPE {
        return None;
    }
    Some((line, keep.len()))
}

/// 公称位置 `nom_across`（across 方向の px）の前後 `win` px にある、枠の線を 1 本検出する。
/// `horizontal` なら横線（沿う座標が x、across が y）。沿う範囲 [lo, hi) の各 1 列（行）で、
/// 暗い連続のうち長さが線幅の範囲で公称に最も近いものの中心を採り、直線を当てる
fn detect_line(
    img: &RgbaImage,
    horizontal: bool,
    nom_across: f64,
    lo: i64,
    hi: i64,
    win: f64,
) -> Option<Line> {
    let win_i = win.round() as i64;
    let scan_lo = nom_across.round() as i64 - win_i - RUN_MAX_PX as i64;
    let scan_hi = nom_across.round() as i64 + win_i + RUN_MAX_PX as i64;
    let mut samples: Vec<(f64, f64)> = Vec::new();
    let columns = (hi - lo).max(0) as usize;
    for t in lo..hi {
        let mut best: Option<(f64, f64)> = None; // (公称からの距離, 中心)
        let mut run_start: Option<i64> = None;
        let consider = |start: i64, end: i64, best: &mut Option<(f64, f64)>| {
            // 暗い連続 [start, end)
            let len = (end - start) as usize;
            if len < RUN_MIN_PX || len > RUN_MAX_PX {
                return;
            }
            let center = (start + end) as f64 / 2.0; // 画素の縁座標（画素 i の中心は i+0.5）
            let dist = (center - nom_across).abs();
            if dist > win {
                return;
            }
            if best.map_or(true, |b| dist < b.0) {
                *best = Some((dist, center));
            }
        };
        for c in scan_lo..=scan_hi {
            let (x, y) = if horizontal { (t, c) } else { (c, t) };
            let dark = luma(img, x, y) < DARK_LUMA;
            match (dark, run_start) {
                (true, None) => run_start = Some(c),
                (false, Some(s)) => {
                    consider(s, c, &mut best);
                    run_start = None;
                }
                _ => {}
            }
        }
        // 走査範囲の端まで暗いままの連続は長すぎる（線でない）ので数えない
        if let Some((_, center)) = best {
            // 沿う座標も画素の中心に揃える（座標系は「画素の縁」基準）
            samples.push((t as f64 + 0.5, center));
        }
    }
    if columns == 0 || (samples.len() as f64) < MIN_COVERAGE * columns as f64 {
        return None;
    }
    fit_line(&samples).and_then(|(line, inliers)| {
        if (inliers as f64) < MIN_COVERAGE * columns as f64 {
            None
        } else {
            Some(line)
        }
    })
}

/// 横線 h（y = h.a + h.b·x）と縦線 v（x = v.a + v.b·y）の交点
fn intersect(h: &Line, v: &Line) -> (f64, f64) {
    let y = (h.a + h.b * v.a) / (1.0 - h.b * v.b);
    let x = v.a + v.b * y;
    (x, y)
}

/// セル（row, col, cell_index）の黒枠をページ画像から検出して吸着する。
/// 見つからない辺は、反対側の辺のずれ・傾きで補い、両側とも無ければ公称位置とする
pub fn locate(img: &RgbaImage, row: usize, col: usize, cell_index: usize) -> CellFrame {
    let nominal = CellFrame::nominal(row, col, cell_index);
    if crate::ablate::off("frame_snap") {
        return nominal;
    }
    let x0 = nominal.nom_x;
    let y0 = nominal.nom_y;
    let x1 = x0 + nominal.cell_px;
    let y1 = y0 + nominal.cell_px;
    let y2 = y1 + nominal.unused_px;
    let trim = layout::mm_to_px(END_TRIM_MM);
    let win = layout::mm_to_px(SEARCH_WINDOW_MM);
    let uwin = layout::mm_to_px(UNUSED_SEARCH_WINDOW_MM);

    let hx = ((x0 + trim).round() as i64, (x1 - trim).round() as i64);
    let vy = ((y0 + trim).round() as i64, (y1 - trim).round() as i64);

    let top = detect_line(img, true, y0, hx.0, hx.1, win);
    let bottom = detect_line(img, true, y1, hx.0, hx.1, win);
    let left = detect_line(img, false, x0, vy.0, vy.1, win);
    let right = detect_line(img, false, x1, vy.0, vy.1, win);

    let fill = |found: Option<Line>, nom: f64, other: Option<Line>, other_nom: f64| -> Line {
        found
            .or_else(|| other.map(|o| Line::shifted_like(&o, nom, other_nom)))
            .unwrap_or(Line { a: nom, b: 0.0 })
    };
    let top_l = fill(top, y0, bottom, y1);
    let bottom_l = fill(bottom, y1, top, y0);
    let left_l = fill(left, x0, right, x1);
    let right_l = fill(right, x1, left, x0);

    // 「使わない」欄の下辺。マスの下辺からの公称 3mm と整合しなければ、マスの下辺に揃える
    let expected_ub = Line::shifted_like(&bottom_l, y2, y1);
    let mid_x = (x0 + x1) / 2.0;
    let ub = match detect_line(img, true, y2, hx.0, hx.1, uwin) {
        Some(l)
            if (l.at(mid_x) - expected_ub.at(mid_x)).abs()
                <= layout::mm_to_px(UNUSED_CONSISTENCY_MM) =>
        {
            l
        }
        _ => expected_ub,
    };

    CellFrame {
        tl: intersect(&top_l, &left_l),
        tr: intersect(&top_l, &right_l),
        bl: intersect(&bottom_l, &left_l),
        br: intersect(&bottom_l, &right_l),
        ul: intersect(&ub, &left_l),
        ur: intersect(&ub, &right_l),
        ..nominal
    }
}

/// 双線形補間で 1 画素を読む（座標は「画素の縁」基準。画素 i の中心が i+0.5。範囲外は白）
pub fn sample_bilinear(img: &RgbaImage, x: f64, y: f64) -> [u8; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let x0 = fx.floor();
    let y0 = fy.floor();
    let ax = fx - x0;
    let ay = fy - y0;
    let get = |xi: i64, yi: i64| -> [f64; 4] {
        if xi < 0 || yi < 0 || xi >= img.width() as i64 || yi >= img.height() as i64 {
            return [255.0, 255.0, 255.0, 255.0];
        }
        let p = img.get_pixel(xi as u32, yi as u32);
        [p[0] as f64, p[1] as f64, p[2] as f64, p[3] as f64]
    };
    let (xi, yi) = (x0 as i64, y0 as i64);
    let p00 = get(xi, yi);
    let p10 = get(xi + 1, yi);
    let p01 = get(xi, yi + 1);
    let p11 = get(xi + 1, yi + 1);
    let mut out = [0u8; 4];
    for c in 0..4 {
        let v = (1.0 - ax) * (1.0 - ay) * p00[c]
            + ax * (1.0 - ay) * p10[c]
            + (1.0 - ax) * ay * p01[c]
            + ax * ay * p11[c];
        out[c] = v.round().clamp(0.0, 255.0) as u8;
    }
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use image::Rgba;

    const WHITE: Rgba<u8> = Rgba([255, 255, 255, 255]);
    const BLACK: Rgba<u8> = Rgba([0, 0, 0, 255]);

    pub(crate) fn page() -> RgbaImage {
        RgbaImage::from_pixel(1000, 1000, WHITE)
    }

    /// セル(0,0,I0) の黒枠（マスの外枠と「使わない」欄）を (dx,dy) px ずらし、
    /// 線幅 5px で描く。`tilt` は右端での縦ずれ（px、線形に増える）
    pub(crate) fn draw_frames(img: &mut RgbaImage, dx: f64, dy: f64, tilt: f64) {
        let (mm_x, mm_y) = layout::get_cell_position(0, 0, 0);
        let x0 = layout::mm_to_px(mm_x);
        let y0 = layout::mm_to_px(mm_y);
        let s = layout::mm_to_px(layout::CELL_SIZE);
        let u = layout::mm_to_px(layout::UNUSED_HEIGHT);
        let w = layout::mm_to_px(layout::FRAME_LINE_WIDTH);
        let shift_y = |x: f64| dy + tilt * (x - x0) / s;
        // 横線: マスの上辺・下辺・欄の下辺
        for (yy, _) in [(y0, 0), (y0 + s, 0), (y0 + s + u, 0)] {
            let mut x = x0;
            while x <= x0 + s {
                let cy = yy + shift_y(x);
                let ya = (cy - w / 2.0).round() as u32;
                for k in 0..w.round() as u32 {
                    img.put_pixel((x + dx).round() as u32, ya + k, BLACK);
                }
                x += 1.0;
            }
        }
        // 縦線: 左辺・右辺（マスと欄をつなげて引く）
        for xx in [x0, x0 + s] {
            let mut y = y0;
            while y <= y0 + s + u {
                let xa = (xx + dx - w / 2.0).round() as u32;
                let yy = (y + dy + tilt * (xx - x0) / s).round() as u32;
                for k in 0..w.round() as u32 {
                    img.put_pixel(xa + k, yy, BLACK);
                }
                y += 1.0;
            }
        }
    }

    #[test]
    fn locate_finds_frame_shifted_by_a_millimetre() {
        // 全体補正の残差 1mm（約 12px）で枠がずれていても、4 辺を見つけて吸着する
        let mut img = page();
        draw_frames(&mut img, 12.0, -10.0, 0.0);
        let f = locate(&img, 0, 0, 0);
        let nominal = CellFrame::nominal(0, 0, 0);
        assert!((f.tl.0 - nominal.tl.0 - 12.0).abs() < 1.0, "tl.x {:?}", f.tl);
        assert!((f.tl.1 - nominal.tl.1 + 10.0).abs() < 1.0, "tl.y {:?}", f.tl);
        assert!((f.br.0 - nominal.br.0 - 12.0).abs() < 1.0, "br.x {:?}", f.br);
        assert!((f.br.1 - nominal.br.1 + 10.0).abs() < 1.0, "br.y {:?}", f.br);
        assert!((f.ul.1 - nominal.ul.1 + 10.0).abs() < 1.0, "ul.y {:?}", f.ul);
    }

    #[test]
    fn locate_without_frame_is_nominal() {
        let img = page();
        let f = locate(&img, 0, 0, 0);
        assert!(f.max_shift_px() < 1e-9, "枠が無いなら公称のまま: {}", f.max_shift_px());
    }

    #[test]
    fn locate_follows_tilted_frame() {
        // 右端で 8px 下がる傾きでも、4 隅が追従する
        let mut img = page();
        draw_frames(&mut img, 0.0, 0.0, 8.0);
        let f = locate(&img, 0, 0, 0);
        let nominal = CellFrame::nominal(0, 0, 0);
        assert!((f.tr.1 - nominal.tr.1 - 8.0).abs() < 1.5, "tr {:?} nominal {:?}", f.tr, nominal.tr);
        assert!((f.tl.1 - nominal.tl.1).abs() < 1.5, "tl {:?}", f.tl);
    }

    #[test]
    fn locate_ignores_handwriting_stroke_inside_window() {
        // 窓の中（上辺の内側 0.8mm）に枠と同じ太さの横画があっても、枠の位置を取り違えない
        let mut img = page();
        draw_frames(&mut img, 0.0, 0.0, 0.0);
        let nominal = CellFrame::nominal(0, 0, 0);
        let y = (nominal.tl.1 + layout::mm_to_px(0.9)).round() as u32;
        for x in (nominal.tl.0 + 40.0) as u32..(nominal.tr.0 - 40.0) as u32 {
            for k in 0..5 {
                img.put_pixel(x, y + k, BLACK);
            }
        }
        let f = locate(&img, 0, 0, 0);
        assert!((f.tl.1 - nominal.tl.1).abs() < 1.5, "tl {:?} nominal {:?}", f.tl, nominal.tl);
    }

    #[test]
    fn locate_ignores_residue_attached_to_the_frame() {
        // 枠の内縁に 5mm ぶん連なる厚み 5px の残渣（枠と合わせて太く見える列）があっても、
        // 検出は残渣に引きずられず、枠そのものの位置を取る
        let mut img = page();
        draw_frames(&mut img, 0.0, 0.0, 0.0);
        let nominal = CellFrame::nominal(0, 0, 0);
        let x_start = (nominal.tl.0 + layout::mm_to_px(3.0)) as u32;
        let x_end = x_start + layout::mm_to_px(5.0) as u32;
        let y = (nominal.tl.1 + layout::mm_to_px(0.2)) as u32;
        for x in x_start..x_end {
            for k in 0..5 {
                img.put_pixel(x, y + k, BLACK);
            }
        }
        let f = locate(&img, 0, 0, 0);
        assert!((f.tl.1 - nominal.tl.1).abs() < 1.0, "tl {:?} nominal {:?}", f.tl, nominal.tl);
        assert!((f.tr.1 - nominal.tr.1).abs() < 1.0, "tr {:?}", f.tr);
    }

    /// 範囲 [100, 400) の横線（y=300、厚み 5px）を、先頭から frac の割合の列だけ描いた画像で検出する
    fn detect_partial(frac: f64) -> Option<Line> {
        let mut img = page();
        let n = (300.0 * frac) as u32;
        for x in 100..100 + n {
            for k in 0..5 {
                img.put_pixel(x, 298 + k, BLACK);
            }
        }
        detect_line(&img, true, 300.5, 100, 400, 15.0)
    }

    #[test]
    fn detect_line_requires_min_coverage() {
        // 線が見つかった列の割合が MIN_COVERAGE（0.35）以上なら検出、未満なら「見つからない」
        let found = detect_partial(0.5).expect("50% の列に線があれば検出する");
        assert!((found.at(250.0) - 300.5).abs() < 1.0, "{found:?}");
        assert!(detect_partial(0.25).is_none(), "25% の列だけでは検出しない");
    }

    #[test]
    fn locate_fills_missing_side_from_the_opposite_side() {
        // 下辺が消えていても（上辺だけ検出）、上辺のずれ（dy=8px）で補い、下の隅も同じだけずれる
        let mut img = page();
        draw_frames(&mut img, 0.0, 8.0, 0.0);
        let nominal = CellFrame::nominal(0, 0, 0);
        let yb = (nominal.bl.1 + 8.0).round() as u32;
        for y in yb - 8..yb + 8 {
            for x in (nominal.bl.0 as u32 + 20)..(nominal.br.0 as u32 - 20) {
                img.put_pixel(x, y, WHITE);
            }
        }
        let f = locate(&img, 0, 0, 0);
        assert!((f.bl.1 - nominal.bl.1 - 8.0).abs() < 1.5, "bl {:?} nominal {:?}", f.bl, nominal.bl);
        assert!((f.br.1 - nominal.br.1 - 8.0).abs() < 1.5, "br {:?}", f.br);
    }

    #[test]
    fn locate_falls_back_to_nominal_when_frame_is_outside_window() {
        // 窓（±1.3mm ≒ 15px）の外へ 3mm（約 35px）ずれた枠は見つからず、公称位置のまま（ずれは吸収しない）
        let mut img = page();
        draw_frames(&mut img, 0.0, 35.0, 0.0);
        let f = locate(&img, 0, 0, 0);
        let nominal = CellFrame::nominal(0, 0, 0);
        assert!((f.tl.1 - nominal.tl.1).abs() < 1.0, "tl {:?}", f.tl);
        assert!((f.bl.1 - nominal.bl.1).abs() < 1.0, "bl {:?}", f.bl);
    }

    #[test]
    fn locate_on_all_black_image_is_nominal() {
        // 全面が黒（暗い連続が長すぎて線とみなさない）なら公称のまま
        let img = RgbaImage::from_pixel(1000, 1000, BLACK);
        let f = locate(&img, 0, 0, 0);
        assert!(f.max_shift_px() < 1e-9, "{}", f.max_shift_px());
    }

    #[test]
    fn locate_on_image_edge_does_not_panic() {
        // 枠の右端と下端が画像の外にはみ出すセルでも落ちず、見えている辺（上辺・左辺）は検出する
        let mut full = page();
        draw_frames(&mut full, 6.0, 5.0, 0.0);
        let small = image::imageops::crop_imm(&full, 0, 0, 400, 500).to_image();
        let f = locate(&small, 0, 0, 0);
        let nominal = CellFrame::nominal(0, 0, 0);
        assert!((f.tl.0 - nominal.tl.0 - 6.0).abs() < 1.5, "tl {:?}", f.tl);
        assert!((f.tl.1 - nominal.tl.1 - 5.0).abs() < 1.5, "tl {:?}", f.tl);
        // 完全に画像の外のセルも公称のまま
        let tiny = RgbaImage::from_pixel(10, 10, WHITE);
        assert!(locate(&tiny, 0, 0, 0).max_shift_px() < 1e-9);
    }

    #[test]
    fn map_is_identity_for_nominal_frame() {
        let f = CellFrame::nominal(2, 1, 1);
        for (x, y) in [(f.nom_x + 10.5, f.nom_y + 33.25), (f.nom_x + 100.0, f.nom_y + f.cell_px + 12.0)] {
            let (mx, my) = f.map(x, y);
            assert!((mx - x).abs() < 1e-9 && (my - y).abs() < 1e-9);
        }
    }

    #[test]
    fn sample_bilinear_is_exact_at_pixel_centres() {
        let mut img = RgbaImage::from_pixel(4, 4, WHITE);
        img.put_pixel(2, 1, Rgba([10, 20, 30, 255]));
        assert_eq!(sample_bilinear(&img, 2.5, 1.5), [10, 20, 30, 255]);
        let half = sample_bilinear(&img, 3.0, 1.5);
        assert_eq!(half[0], ((10.0 + 255.0) / 2.0f64).round() as u8);
    }
}
