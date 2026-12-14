//! マーカー検出の比較入口（#145・検証用）。本番の経路には含まれない（feature `marker-ratio`）。
//!
//!   cargo run --release --features marker-ratio --example marker_compare -- <mode> <画像>...
//!
//! mode:
//!   current … 現行（ブロブ方式）。pipeline.rs と同じ手順（大津→二値化→背景除去→中心→四隅→向き）
//!   target  … 同心円（1:1:3:1:1、左上のみ 2:1:1:1:2）の走査線比
//!   ring    … 旧マーカー（細い輪）を走査線比で検出（実写の旧テンプレ用。3 個の輪だけ）
//!   cands   … 同心円の候補の件数（通常 1:1:3:1:1・向き 2:1:1:1:2。誤検出の数の確認用）
//!   qr      … QR（rqrr）の角の座標（テンプレの QR を追加の基準点に使えるかの調査用）
//! 画像ごとに 1 行の JSON を標準出力へ出す（時間は二値化を含まない検出だけ）。

use image::DynamicImage;
use mfc::marker;
use mfc::marker_ratio;
use serde_json::{json, Value};
use std::time::Instant;

fn pt(p: (f64, f64)) -> Value {
    json!([p.0, p.1])
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        eprintln!("使い方: marker_compare <current|target|ring|cands|qr> <画像>...");
        std::process::exit(2);
    }
    let mode = args[0].as_str();
    for path in &args[1..] {
        let img = match image::open(path) {
            Ok(i) => i,
            Err(e) => {
                println!("{}", json!({"file": path, "ok": false, "err": format!("読めない: {e}")}));
                continue;
            }
        };
        let gray = DynamicImage::ImageRgba8(img.to_rgba8()).into_luma8();
        let t0 = Instant::now();
        let mut v = match mode {
            "current" => run_current(&gray),
            "target" => run_target(&gray),
            "ring" => run_ring(&gray),
            "qr" => run_qr(&gray),
            "cands" => run_cands(&gray),
            _ => json!({"ok": false, "err": "mode 不明"}),
        };
        v["file"] = json!(path);
        v["w"] = json!(gray.width());
        v["h"] = json!(gray.height());
        v["ms"] = json!(t0.elapsed().as_secs_f64() * 1000.0);
        println!("{v}");
    }
}

fn run_current(gray: &image::GrayImage) -> Value {
    let threshold = marker::otsu_threshold(gray);
    let mut binary = marker::binarize(gray, threshold);
    marker::mask_border_background(&mut binary);
    let hint = marker::detect_center_marker(&binary);
    match marker::detect_markers(&binary, gray, hint.as_ref()) {
        Ok(m) => {
            let ori = marker::detect_orientation(&binary, &m);
            let (tl_index, rotation) = ori.unwrap_or((usize::MAX, 999));
            // m は画像の隅順 [左上, 右上, 左下, 右下]。向きが 0° なら左上=本物の左上
            json!({
                "ok": true,
                "tl": [m[0].cx, m[0].cy], "tr": [m[1].cx, m[1].cy],
                "bl": [m[2].cx, m[2].cy], "br": [m[3].cx, m[3].cy],
                "center": hint.as_ref().map(|c| json!([c.cx, c.cy])),
                "tl_index": tl_index, "rotation": rotation,
            })
        }
        Err(e) => json!({"ok": false, "err": e}),
    }
}

fn run_target(gray: &image::GrayImage) -> Value {
    let threshold = marker::otsu_threshold(gray);
    let binary = marker::binarize(gray, threshold);
    match marker_ratio::detect_markers_ratio(&binary) {
        Ok(q) => json!({
            "ok": true, "tl": pt(q.tl), "tr": pt(q.tr), "bl": pt(q.bl), "br": pt(q.br),
            "center": pt(q.center), "score": q.score,
        }),
        Err(e) => json!({"ok": false, "err": e}),
    }
}

fn run_cands(gray: &image::GrayImage) -> Value {
    let threshold = marker::otsu_threshold(gray);
    let binary = marker::binarize(gray, threshold);
    let t = marker_ratio::find_candidates(&binary, marker_ratio::Kind::Target);
    let o = marker_ratio::find_candidates(&binary, marker_ratio::Kind::Orient);
    json!({"ok": true, "target": t.len(), "orient": o.len()})
}

fn run_ring(gray: &image::GrayImage) -> Value {
    let threshold = marker::otsu_threshold(gray);
    let binary = marker::binarize(gray, threshold);
    let rings = marker_ratio::detect_rings(&binary);
    let list: Vec<Value> = rings
        .iter()
        .map(|c| json!({"x": c.cx, "y": c.cy, "size": c.size}))
        .collect();
    json!({"ok": !rings.is_empty(), "rings": list})
}

fn run_qr(gray: &image::GrayImage) -> Value {
    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(
        gray.width() as usize,
        gray.height() as usize,
        |x, y| gray.get_pixel(x as u32, y as u32)[0],
    );
    let grids = prepared.detect_grids();
    let list: Vec<Value> = grids
        .iter()
        .map(|g| {
            let b: Vec<Value> = g.bounds.iter().map(|p| json!([p.x, p.y])).collect();
            json!({"bounds": b, "decoded": g.decode().is_ok()})
        })
        .collect();
    json!({"ok": !grids.is_empty(), "grids": list})
}
