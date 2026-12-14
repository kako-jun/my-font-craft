//! 同心円ファインダー（走査線の黒白の幅の比）によるマーカー検出のプロトタイプ（#145・検証用）。
//!
//! 本番の既定経路（pipeline.rs）からは呼ばない。cargo feature `marker-ratio` でのみビルドされ、
//! 本番 WASM には入らない。比較の入口は `cli/examples/marker_compare.rs`。
//! 結果と採用可否は docs/marker-detection.md。
//!
//! 方式（QR のファインダーと同じ発想）:
//! 1. 二値化画像を行ごとに走査し、黒白の連長が既定の比になっている箇所を候補にする
//!    （ブロブ化も、リングが割れたときの併合もしない。大きさにも依存しない）
//! 2. 候補の中心から 48 方向（7.5°刻み）に放射状に走査し、黒白の境界の半径が期待の比と合うか確かめる
//!    （同心円なので、どの方向でも同じ半径になる。正方形のファインダー・罫線の角・文字は落ちる）。
//!    同じ走査から中心を精緻化する
//! 3. 紙の位置は仮定しない（画像全体を走査）。4 隅 + 中心の 5 点の幾何整合で組み合わせを選ぶ
//!
//! 向きの判別: 左上だけ比を変える（通常 1:1:3:1:1、左上 2:1:1:1:2。外径は同じ）。
//! 現行の旧マーカー（細い輪）の検出は `detect_rings`（実写の旧テンプレ用の比較）。

use image::GrayImage;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// 1:1:3:1:1（黒白黒白黒）
    Target,
    /// 2:1:1:1:2（左上の向き判別用）
    Orient,
    /// 細い輪（旧マーカー）: 黒（細）・白（広）・黒（細）
    Ring,
}

impl Kind {
    /// 中心から外へ向かう境界の半径（単位 u = 外径/7）。中心の色は Target/Orient=黒、Ring=白
    fn radii_u(self) -> &'static [f64] {
        match self {
            Kind::Target => &[1.5, 2.5, 3.5],
            Kind::Orient => &[0.5, 1.5, 3.5],
            Kind::Ring => &[],
        }
    }
    fn ratios(self) -> &'static [f64] {
        match self {
            Kind::Target => &[1.0, 1.0, 3.0, 1.0, 1.0],
            Kind::Orient => &[2.0, 1.0, 1.0, 1.0, 2.0],
            Kind::Ring => &[],
        }
    }
}

#[derive(Debug, Clone)]
pub struct Candidate {
    pub cx: f64,
    pub cy: f64,
    /// 外径（px）
    pub size: f64,
    pub kind: Kind,
}

#[derive(Debug, Clone)]
pub struct Quad {
    pub tl: (f64, f64),
    pub tr: (f64, f64),
    pub bl: (f64, f64),
    pub br: (f64, f64),
    pub center: (f64, f64),
    pub score: f64,
}

/// 外径の許容範囲（px）。画像の幅に対する比（8mm / 210mm = 3.8%。紙が小さく写る場合を含め 1%〜15%）
fn size_range(w: u32) -> (f64, f64) {
    (w as f64 * 0.01, w as f64 * 0.15)
}

#[derive(Clone, Copy)]
struct Hit {
    cx: f64,
    cy: f64,
    t: f64,
}

/// 行を走査して、連長の比が合う箇所を集める
fn scan_rows(binary: &GrayImage, kind: Kind) -> Vec<Hit> {
    let w = binary.width() as usize;
    let h = binary.height() as usize;
    let raw = binary.as_raw();
    let (tmin, tmax) = size_range(binary.width());
    let mut hits = Vec::new();
    let mut runs: Vec<(usize, usize)> = Vec::with_capacity(256); // (start, len)。偶数番目が黒
    for y in 0..h {
        let row = &raw[y * w..(y + 1) * w];
        runs.clear();
        let mut x = 0;
        // 先頭は黒の連長として扱う（先頭が白なら長さ 0 の黒を置く）
        let mut cur_black = row[0] == 0;
        if !cur_black {
            runs.push((0, 0));
        }
        let mut start = 0;
        while x < w {
            let is_black = row[x] == 0;
            if is_black != cur_black {
                runs.push((start, x - start));
                start = x;
                cur_black = is_black;
            }
            x += 1;
        }
        runs.push((start, w - start));
        // 黒始まりの連長に揃える（runs[0] が黒）
        let n = runs.len();
        match kind {
            Kind::Target | Kind::Orient => {
                let r = kind.ratios();
                let mut i = 0;
                while i + 5 <= n {
                    let ls = [
                        runs[i].1 as f64,
                        runs[i + 1].1 as f64,
                        runs[i + 2].1 as f64,
                        runs[i + 3].1 as f64,
                        runs[i + 4].1 as f64,
                    ];
                    let total: f64 = ls.iter().sum();
                    if total >= tmin && total <= tmax {
                        let u = total / 7.0;
                        let tol = (0.6 * u).max(1.5);
                        if (0..5).all(|k| (ls[k] - r[k] * u).abs() <= tol) {
                            hits.push(Hit {
                                cx: runs[i + 2].0 as f64 + ls[2] / 2.0,
                                cy: y as f64,
                                t: total,
                            });
                        }
                    }
                    i += 2;
                }
            }
            Kind::Ring => {
                let mut i = 0;
                while i + 3 <= n {
                    let a = runs[i].1 as f64;
                    let b = runs[i + 1].1 as f64;
                    let c = runs[i + 2].1 as f64;
                    let total = a + b + c;
                    let wmean = (a + c) / 2.0;
                    if a >= 1.0
                        && c >= 1.0
                        && total >= tmin
                        && total <= tmax
                        && (a - c).abs() <= 0.5 * a.max(c) + 1.0
                        && b / wmean >= 6.0
                        && b / wmean <= 60.0
                    {
                        hits.push(Hit {
                            cx: runs[i + 1].0 as f64 + b / 2.0,
                            cy: y as f64,
                            t: total,
                        });
                    }
                    i += 2;
                }
            }
        }
    }
    hits
}

/// 隣り合う行のヒットを束ねる。既存の束を末尾から線形に探す（ヒット数は桁違いに少なく、検証用なので索引は持たない）
fn cluster(hits: &[Hit]) -> Vec<Hit> {
    struct C {
        sx: f64,
        sy: f64,
        st: f64,
        n: f64,
        last_y: f64,
        cx: f64,
        t: f64,
    }
    let mut cs: Vec<C> = Vec::new();
    for h in hits {
        let mut found = None;
        for (i, c) in cs.iter().enumerate().rev() {
            if h.cy - c.last_y > 3.0 {
                continue;
            }
            if (h.cx - c.cx).abs() < 0.35 * c.t {
                found = Some(i);
                break;
            }
        }
        match found {
            Some(i) => {
                let c = &mut cs[i];
                c.sx += h.cx;
                c.sy += h.cy;
                c.st += h.t;
                c.n += 1.0;
                c.last_y = h.cy;
                c.cx = c.sx / c.n;
                c.t = c.st / c.n;
            }
            None => cs.push(C {
                sx: h.cx,
                sy: h.cy,
                st: h.t,
                n: 1.0,
                last_y: h.cy,
                cx: h.cx,
                t: h.t,
            }),
        }
    }
    cs.iter()
        .map(|c| Hit {
            cx: c.sx / c.n,
            cy: c.sy / c.n,
            t: c.st / c.n,
        })
        .collect()
}

fn sample(binary: &GrayImage, x: f64, y: f64) -> Option<bool> {
    let xi = x.round();
    let yi = y.round();
    if xi < 0.0 || yi < 0.0 || xi >= binary.width() as f64 || yi >= binary.height() as f64 {
        return None;
    }
    Some(binary.as_raw()[yi as usize * binary.width() as usize + xi as usize] == 0)
}

/// 中心から角度 ang の向きに半径方向へ走査し、色が変わる半径（px）を最大 k 個返す。
/// 開始色は start_black。画像の外へ出たら None
fn radial_transitions(
    binary: &GrayImage,
    cx: f64,
    cy: f64,
    ang: f64,
    start_black: bool,
    max_r: f64,
    k: usize,
) -> Option<Vec<f64>> {
    let (dx, dy) = (ang.cos(), ang.sin());
    let mut cur = start_black;
    let mut out = Vec::new();
    let mut r = 0.0;
    let step = 0.5;
    while r <= max_r && out.len() < k {
        let v = sample(binary, cx + dx * r, cy + dy * r)?;
        if v != cur {
            out.push(r - step / 2.0);
            cur = v;
        }
        r += step;
    }
    Some(out)
}

/// 放射走査で同心円か確かめ、中心と外径を精緻化する。合わなければ None
/// 放射走査の本数。8 本だと 22.5° 傾いた正方形が円に見える（どの方向でも辺までの距離が等しくなる）ので 48 本にする
const RAYS: usize = 48;

fn verify(binary: &GrayImage, hit: Hit, kind: Kind) -> Option<Candidate> {
    let (mut cx, mut cy) = (hit.cx, hit.cy);
    let mut size = hit.t;
    for _ in 0..2 {
        let u = size / 7.0;
        let (start_black, k) = if kind == Kind::Ring { (false, 2) } else { (true, 3) };
        let tol = (0.6 * u).max(1.5);
        let mut outer = [None::<f64>; RAYS];
        let mut inner: Vec<f64> = Vec::new();
        let mut all_outer: Vec<f64> = Vec::new();
        for (d, slot) in outer.iter_mut().enumerate() {
            let ang = d as f64 * std::f64::consts::TAU / RAYS as f64;
            let tr = radial_transitions(binary, cx, cy, ang, start_black, size * 0.8, k)?;
            if tr.len() < k {
                continue;
            }
            let ok = if kind == Kind::Ring {
                // 中心は白。輪の太さ（tr[1]-tr[0]）は外径の 15% 以下
                tr[1] - tr[0] > 0.5 && tr[1] - tr[0] < size * 0.15
            } else {
                (0..3).all(|j| (tr[j] - kind.radii_u()[j] * u).abs() <= tol)
            };
            all_outer.push(tr[k - 1]);
            if ok {
                *slot = Some(tr[k - 1]);
                inner.push(tr[0]);
            }
        }
        if kind != Kind::Ring {
            // 全方向の外縁の半径がそろっているか（円か。正方形は斜めで 1.41 倍。傾いた円は 1.2 倍まで許す）
            // 外れ値（ほこり・文字の食い込み）に引きずられないよう、10〜90 パーセンタイルで比べる
            all_outer.sort_by(|a, b| a.total_cmp(b));
            if all_outer.is_empty() {
                return None;
            }
            let n = all_outer.len();
            let lo = all_outer[n / 10];
            let hi = all_outer[(n * 9 / 10).min(n - 1)];
            if hi > 1.2 * lo + 1.0 {
                return None;
            }
        }
        let pass = outer.iter().flatten().count();
        if pass * 4 < RAYS * 3 {
            return None;
        }
        if kind == Kind::Ring {
            // 全方向の内側の半径がそろっているか（円か。正方形の枠は斜めで 1.41 倍。傾いた円は 1.25 倍まで許す）
            let lo = inner.iter().cloned().fold(f64::MAX, f64::min);
            let hi = inner.iter().cloned().fold(0.0, f64::max);
            if hi > 1.25 * lo + 2.0 {
                return None;
            }
        }
        // 中心の更新: 反対向きの外側の半径の差の半分だけ動かす（軸ごとに平均）
        let (mut mx, mut my, mut cnt) = (0.0, 0.0, 0.0);
        for a in 0..RAYS / 2 {
            if let (Some(p), Some(m)) = (outer[a], outer[a + RAYS / 2]) {
                let ang = a as f64 * std::f64::consts::TAU / RAYS as f64;
                mx += ang.cos() * (p - m) / 2.0;
                my += ang.sin() * (p - m) / 2.0;
                cnt += 1.0;
            }
        }
        if cnt > 0.0 {
            cx += mx / cnt;
            cy += my / cnt;
        }
        size = 2.0 * outer.iter().flatten().sum::<f64>() / pass as f64;
    }
    Some(Candidate { cx, cy, size, kind })
}

/// 近い同種の候補を 1 つにまとめる
fn dedup(mut cs: Vec<Candidate>) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    cs.sort_by(|a, b| b.size.total_cmp(&a.size));
    for c in cs {
        if out
            .iter()
            .any(|o| (o.cx - c.cx).hypot(o.cy - c.cy) < 0.6 * o.size.max(c.size))
        {
            continue;
        }
        out.push(c);
    }
    out
}

/// 画像全体から kind の候補を集める
pub fn find_candidates(binary: &GrayImage, kind: Kind) -> Vec<Candidate> {
    let hits = scan_rows(binary, kind);
    let cl = cluster(&hits);
    let v: Vec<Candidate> = cl.into_iter().filter_map(|h| verify(binary, h, kind)).collect();
    dedup(v)
}

/// 旧マーカー（細い輪）の候補。実写の旧テンプレート用の比較
pub fn detect_rings(binary: &GrayImage) -> Vec<Candidate> {
    find_candidates(binary, Kind::Ring)
}

fn dist(a: (f64, f64), b: (f64, f64)) -> f64 {
    (a.0 - b.0).hypot(a.1 - b.1)
}

/// レイアウトの期待値（mm）: 左上〜右上 198 / 左上〜左下 283.915
const EXPECTED_ASPECT: f64 = 198.0 / 283.915;

/// 同心円マーカー 4 隅 + 中心の検出。向きは左上の比（Orient）で決まる
pub fn detect_markers_ratio(binary: &GrayImage) -> Result<Quad, String> {
    let targets = find_candidates(binary, Kind::Target);
    let orients = find_candidates(binary, Kind::Orient);
    if orients.is_empty() {
        return Err(format!(
            "向きマーカー（2:1:1:1:2）が見つかりません（通常 {} 件）",
            targets.len()
        ));
    }
    if targets.len() < 4 {
        return Err(format!(
            "通常マーカー（1:1:3:1:1）が足りません（{} 件、向き {} 件）",
            targets.len(),
            orients.len()
        ));
    }
    let mut best: Option<Quad> = None;
    let n = targets.len();
    for o in &orients {
        let tl = (o.cx, o.cy);
        for ci in 0..n {
            let c = &targets[ci];
            // 中心マーカーは 6mm、角は 8mm（外径比 0.75）
            let ratio = c.size / o.size;
            if !(0.45..=1.1).contains(&ratio) {
                continue;
            }
            for i in 0..n {
                if i == ci {
                    continue;
                }
                for j in (i + 1)..n {
                    if j == ci {
                        continue;
                    }
                    for k in (j + 1)..n {
                        if k == ci {
                            continue;
                        }
                        let tri = [&targets[i], &targets[j], &targets[k]];
                        if let Some(q) = score_quad(o, c, tri, tl) {
                            if best.as_ref().map_or(true, |b| q.score < b.score) {
                                best = Some(q);
                            }
                        }
                    }
                }
            }
        }
    }
    best.ok_or_else(|| {
        format!(
            "4 隅 + 中心の幾何が整合する組み合わせがありません（通常 {} 件、向き {} 件）",
            n,
            orients.len()
        )
    })
}

fn score_quad(o: &Candidate, c: &Candidate, tri: [&Candidate; 3], tl: (f64, f64)) -> Option<Quad> {
    // 左上から最も遠い 1 点が右下。残り 2 点を外積で右上・左下に振る
    let mut pts: Vec<&Candidate> = tri.to_vec();
    pts.sort_by(|a, b| {
        dist(tl, (b.cx, b.cy))
            .total_cmp(&dist(tl, (a.cx, a.cy)))
    });
    let br = pts[0];
    let (a, b) = (pts[1], pts[2]);
    let cross = (a.cx - tl.0) * (b.cy - tl.1) - (a.cy - tl.1) * (b.cx - tl.0);
    let (tr, bl) = if cross > 0.0 { (a, b) } else { (b, a) };
    let (trp, blp, brp) = ((tr.cx, tr.cy), (bl.cx, bl.cy), (br.cx, br.cy));
    let cp = (c.cx, c.cy);
    // 外径の一貫性（透視で 40% まで）
    for s in [tr.size, bl.size, br.size] {
        if (s / o.size - 1.0).abs() > 0.4 {
            return None;
        }
    }
    let top = dist(tl, trp);
    let bottom = dist(blp, brp);
    let left = dist(tl, blp);
    let right = dist(trp, brp);
    if top < 1.0 || left < 1.0 {
        return None;
    }
    let aspect = (top + bottom) / (left + right);
    if (aspect / EXPECTED_ASPECT - 1.0).abs() > 0.22 {
        return None;
    }
    let side_h = (top / bottom - 1.0).abs();
    let side_v = (left / right - 1.0).abs();
    if side_h > 0.3 || side_v > 0.3 {
        return None;
    }
    // 中心 = 対角線の交点
    let inter = diag_intersection(tl, brp, trp, blp)?;
    let diag = dist(tl, brp);
    let center_err = dist(inter, cp) / diag;
    if center_err > 0.03 {
        return None;
    }
    // 4 隅が凸四角形で時計回り（画像座標）であること
    let cr = (trp.0 - tl.0) * (blp.1 - tl.1) - (trp.1 - tl.1) * (blp.0 - tl.0);
    if cr <= 0.0 {
        return None;
    }
    let score = (aspect / EXPECTED_ASPECT - 1.0).abs() + side_h + side_v + 8.0 * center_err;
    Some(Quad {
        tl,
        tr: trp,
        bl: blp,
        br: brp,
        center: cp,
        score,
    })
}

fn diag_intersection(
    a: (f64, f64),
    b: (f64, f64),
    c: (f64, f64),
    d: (f64, f64),
) -> Option<(f64, f64)> {
    let (x1, y1, x2, y2) = (a.0, a.1, b.0, b.1);
    let (x3, y3, x4, y4) = (c.0, c.1, d.0, d.1);
    let den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if den.abs() < 1e-9 {
        return None;
    }
    let t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
    Some((x1 + t * (x2 - x1), y1 + t * (y2 - y1)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Luma;

    /// 同心円を描いた二値画像（黒=0）。radii は外側から (半径, 色) を重ね塗りする
    fn draw_target(img: &mut GrayImage, cx: f64, cy: f64, u: f64, orient: bool) {
        let rings: &[(f64, u8)] = if orient {
            &[(3.5, 0), (1.5, 255), (0.5, 0)]
        } else {
            &[(3.5, 0), (2.5, 255), (1.5, 0)]
        };
        for (r, v) in rings {
            let rr = r * u;
            for y in (cy - rr - 1.0) as i32..=(cy + rr + 1.0) as i32 {
                for x in (cx - rr - 1.0) as i32..=(cx + rr + 1.0) as i32 {
                    if x < 0 || y < 0 || x >= img.width() as i32 || y >= img.height() as i32 {
                        continue;
                    }
                    if ((x as f64 - cx).powi(2) + (y as f64 - cy).powi(2)).sqrt() <= rr {
                        img.put_pixel(x as u32, y as u32, Luma([*v]));
                    }
                }
            }
        }
    }

    #[test]
    fn finds_target_and_orient_and_rejects_square_finder() {
        let mut img = GrayImage::from_pixel(600, 600, Luma([255]));
        draw_target(&mut img, 100.0, 120.0, 10.0, false);
        draw_target(&mut img, 400.0, 130.0, 10.0, true);
        // 正方形のファインダー（7x7 モジュール）は同心円ではないので落ちる
        for y in 300..370 {
            for x in 300..370 {
                let (dx, dy) = ((x - 300) / 10, (y - 300) / 10);
                let ring = dx == 0 || dx == 6 || dy == 0 || dy == 6;
                let core = (2..=4).contains(&dx) && (2..=4).contains(&dy);
                if ring || core {
                    img.put_pixel(x, y, Luma([0]));
                }
            }
        }
        let t = find_candidates(&img, Kind::Target);
        assert_eq!(t.len(), 1, "{t:?}");
        assert!((t[0].cx - 100.0).abs() < 1.5 && (t[0].cy - 120.0).abs() < 1.5, "{t:?}");
        assert!((t[0].size - 70.0).abs() < 4.0);
        let o = find_candidates(&img, Kind::Orient);
        assert_eq!(o.len(), 1, "{o:?}");
        assert!((o[0].cx - 400.0).abs() < 1.5);
    }

    /// 22.5° 傾いた正方形のファインダーは、8 方向の放射走査では円に見える（どの方向も辺までの距離が等しい）。
    /// 48 方向にして斜めの方向を含めることで落ちる
    #[test]
    fn rotated_square_finder_is_rejected() {
        let mut img = GrayImage::from_pixel(600, 600, Luma([255]));
        let ang = 22.5f64.to_radians();
        let (ca, sa) = (ang.cos(), ang.sin());
        for y in 0..600 {
            for x in 0..600 {
                let (dx, dy) = (x as f64 - 300.0, y as f64 - 300.0);
                let (u, v) = (dx * ca + dy * sa, -dx * sa + dy * ca);
                let (mx, my) = ((u + 35.0).div_euclid(10.0), (v + 35.0).div_euclid(10.0));
                if !(0.0..7.0).contains(&mx) || !(0.0..7.0).contains(&my) {
                    continue;
                }
                let ring = mx == 0.0 || mx == 6.0 || my == 0.0 || my == 6.0;
                let core = (2.0..=4.0).contains(&mx) && (2.0..=4.0).contains(&my);
                if ring || core {
                    img.put_pixel(x, y, Luma([0]));
                }
            }
        }
        assert!(find_candidates(&img, Kind::Target).is_empty());
    }

    fn put_disk(img: &mut GrayImage, cx: f64, cy: f64, r: f64, v: u8) {
        for y in (cy - r - 1.0) as i32..=(cy + r + 1.0) as i32 {
            for x in (cx - r - 1.0) as i32..=(cx + r + 1.0) as i32 {
                if x >= 0
                    && y >= 0
                    && (x as f64 - cx).hypot(y as f64 - cy) <= r
                    && (x as u32) < img.width()
                    && (y as u32) < img.height()
                {
                    img.put_pixel(x as u32, y as u32, Luma([v]));
                }
            }
        }
    }

    /// 外縁に黒い突起（ほこり・文字の食い込み）が数本の走査線にだけ付いても検出される。
    /// 10〜90 パーセンタイルを max/min にすると、外縁の半径の比が 1.2 を超えて落ちる
    #[test]
    fn outer_outliers_do_not_break_detection() {
        let mut img = GrayImage::from_pixel(1000, 400, Luma([255]));
        draw_target(&mut img, 200.0, 200.0, 10.0, false);
        // 3 方向（30°・105°・202.5°。放射走査の 7.5° 刻みに合わせる）の外縁に、半径 36〜50 の細い突起（幅 3px 前後）。
        // 外れ値は 48 本中 3 本なので 10〜90 パーセンタイルでは無視できる（max/min だと比が 1.6 になる）
        for deg in [30.0f64, 105.0, 202.5] {
            let a = deg.to_radians();
            for k in 360..500 {
                let r = k as f64 / 10.0;
                put_disk(&mut img, 200.0 + r * a.cos(), 200.0 + r * a.sin(), 1.5, 0);
            }
        }
        // 散らした黒点（外側の白地）
        for (x, y) in [(120.0, 120.0), (290.0, 150.0), (250.0, 300.0), (150.0, 280.0)] {
            put_disk(&mut img, x, y, 2.0, 0);
        }
        let t = find_candidates(&img, Kind::Target);
        assert_eq!(t.len(), 1, "{t:?}");
    }

    /// 外縁が 1.5 倍に伸びた全周のゆがみ（円でない）は落ちる
    #[test]
    fn non_circular_outer_edge_is_rejected() {
        let mut img = GrayImage::from_pixel(1000, 400, Luma([255]));
        draw_target(&mut img, 200.0, 200.0, 10.0, false);
        // 上下に黒い帯を足して外縁を縦に 1.5 倍にする（広い範囲の方向で半径が増える）
        for y in 165..235 {
            for x in 182..218 {
                img.put_pixel(x, y, Luma([0]));
            }
        }
        for y in 150..250 {
            for x in 190..210 {
                img.put_pixel(x, y, Luma([0]));
            }
        }
        assert!(find_candidates(&img, Kind::Target).is_empty());
    }

    /// 中心の精緻化: 画素の格子に乗らない中心でも 1px 以内
    #[test]
    fn center_refinement_is_accurate() {
        for (cx, cy) in [(200.4, 200.6), (199.7, 201.3), (200.0, 199.5)] {
            let mut img = GrayImage::from_pixel(1000, 400, Luma([255]));
            draw_target(&mut img, cx, cy, 10.0, false);
            let t = find_candidates(&img, Kind::Target);
            assert_eq!(t.len(), 1);
            assert!(dist((t[0].cx, t[0].cy), (cx, cy)) < 1.0, "{t:?} 真値=({cx},{cy})");
        }
    }

    /// 中心の精緻化そのもの: 約 3px（斜め）ずれた初期値から、1px 以内の中心に収束する
    #[test]
    fn verify_pulls_a_displaced_start_to_the_true_center() {
        let mut img = GrayImage::from_pixel(1000, 400, Luma([255]));
        draw_target(&mut img, 200.0, 200.0, 10.0, false);
        let c = verify(&img, Hit { cx: 202.0, cy: 198.0, t: 70.0 }, Kind::Target)
            .expect("ずれていても同心円として検証できる");
        assert!(dist((c.cx, c.cy), (200.0, 200.0)) < 1.0, "{c:?}");
    }

    /// 旧マーカー（細い輪）: 見つかり、中心の誤差が 1px 以内。正方形の枠は落ちる
    #[test]
    fn ring_is_found_and_square_frame_is_rejected() {
        let mut img = GrayImage::from_pixel(1000, 400, Luma([255]));
        put_disk(&mut img, 150.3, 200.4, 50.0, 0);
        put_disk(&mut img, 150.3, 200.4, 46.0, 255);
        // 正方形の枠（一辺 100・線幅 4）
        for y in 150..250 {
            for x in 350..450 {
                if x < 354 || x >= 446 || y < 154 || y >= 246 {
                    img.put_pixel(x, y, Luma([0]));
                }
            }
        }
        let r = detect_rings(&img);
        assert_eq!(r.len(), 1, "{r:?}");
        assert!(dist((r[0].cx, r[0].cy), (150.3, 200.4)) < 1.0, "{r:?}");
    }

    #[test]
    fn five_points_quad_is_selected_and_orientation_follows_orient() {
        let mut img = GrayImage::from_pixel(1000, 1400, Luma([255]));
        let u = 10.0;
        // 198 x 283.9 を 2.0 倍した配置（左上が向きマーカー）
        let (x0, y0, w, h) = (100.0, 100.0, 396.0, 568.0);
        draw_target(&mut img, x0, y0, u, true);
        draw_target(&mut img, x0 + w, y0, u, false);
        draw_target(&mut img, x0, y0 + h, u, false);
        draw_target(&mut img, x0 + w, y0 + h, u, false);
        draw_target(&mut img, x0 + w / 2.0, y0 + h / 2.0, u * 0.75, false);
        let q = detect_markers_ratio(&img).expect("検出できる");
        assert!(dist(q.tl, (x0, y0)) < 2.0, "{q:?}");
        assert!(dist(q.br, (x0 + w, y0 + h)) < 2.0, "{q:?}");
    }

    #[test]
    fn no_orient_is_reported_as_error() {
        let mut img = GrayImage::from_pixel(600, 600, Luma([255]));
        draw_target(&mut img, 100.0, 120.0, 10.0, false);
        assert!(detect_markers_ratio(&img).is_err());
    }
}
