use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // HEAD 自体とコミットログの更新で再実行（packed-refs 環境でも .git/logs/HEAD は更新される）
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../.git/logs/HEAD");
    // CF Pages 等のビルド環境変数を監視
    println!("cargo:rerun-if-env-changed=CF_PAGES_COMMIT_SHA");
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    println!("cargo:rerun-if-env-changed=MFC_BUILD_GIT_SHA_OVERRIDE");

    // 環境変数を空文字列フィルタ付きで取得するヘルパ
    // CI では未設定変数が空文字列としてエクスポートされることがあるため
    let env_nonempty = |k: &str| std::env::var(k).ok().filter(|s| !s.is_empty());

    // 優先順位: 明示的オーバーライド → CF Pages → GitHub Actions → git rev-parse → "unknown"
    let sha = env_nonempty("MFC_BUILD_GIT_SHA_OVERRIDE")
        .or_else(|| env_nonempty("CF_PAGES_COMMIT_SHA"))
        .or_else(|| env_nonempty("GITHUB_SHA"))
        .map(|s| s.chars().take(7).collect::<String>())
        .or_else(|| {
            Command::new("git")
                .args(["rev-parse", "--short=7", "HEAD"])
                .output()
                .ok()
                .and_then(|o| {
                    if o.status.success() {
                        let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
                        if s.is_empty() {
                            None
                        } else {
                            Some(s)
                        }
                    } else {
                        None
                    }
                })
        })
        .unwrap_or_else(|| "unknown".to_string());
    println!("cargo:rustc-env=MFC_BUILD_GIT_SHA={sha}");

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    println!("cargo:rustc-env=MFC_BUILD_UNIX_TS={ts}");

    generate_layout_consts();
}

/// レイアウト定義の単一正本 `src/lib/template/layout.json`（Issue #147）から
/// Rust 側の定数ファイル `layout_consts.rs` を生成する。
/// TS 側（src/lib/template/layout.ts）も同じ JSON を読むため、幾何定数は
/// ここに生成されるものと layout.ts で二重管理にならない。
fn generate_layout_consts() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let json_path = std::path::Path::new(&manifest_dir).join("../src/lib/template/layout.json");
    println!("cargo:rerun-if-changed={}", json_path.display());

    let text = std::fs::read_to_string(&json_path)
        .unwrap_or_else(|e| panic!("layout.json が読めません ({}): {e}", json_path.display()));
    let v: serde_json::Value =
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("layout.json の解析に失敗: {e}"));

    let get = |path: &[&str]| -> &serde_json::Value {
        let mut cur = &v;
        for key in path {
            cur = cur
                .get(key)
                .unwrap_or_else(|| panic!("layout.json に {} がありません", path.join(".")));
        }
        cur
    };
    let f64_of = |path: &[&str]| -> f64 {
        get(path)
            .as_f64()
            .unwrap_or_else(|| panic!("layout.json の {} が数値ではありません", path.join(".")))
    };
    let usize_of = |path: &[&str]| -> u64 {
        get(path)
            .as_u64()
            .unwrap_or_else(|| panic!("layout.json の {} が整数ではありません", path.join(".")))
    };
    let bool_of = |path: &[&str]| -> bool {
        get(path)
            .as_bool()
            .unwrap_or_else(|| panic!("layout.json の {} が真偽値ではありません", path.join(".")))
    };

    // (定数名, JSON パス) — f64 の幾何定数
    let f64_consts: &[(&str, &[&str])] = &[
        ("PAGE_WIDTH", &["page", "width"]),
        ("PAGE_HEIGHT", &["page", "height"]),
        ("MARGIN", &["page", "margin"]),
        ("HEADER_HEIGHT", &["headerHeight"]),
        ("BODY_START_X", &["bodyStart", "x"]),
        ("BODY_START_Y", &["bodyStart", "y"]),
        ("COL_WIDTH", &["grid", "colWidth"]),
        ("ROW_HEIGHT", &["grid", "rowHeight"]),
        ("CELL_SIZE", &["cell", "size"]),
        ("UNUSED_HEIGHT", &["cell", "unusedHeight"]),
        ("CELL_GAP", &["cell", "gap"]),
        ("SAMPLE_WIDTH", &["cell", "sampleWidth"]),
        ("FRAME_LINE_WIDTH", &["frameLineWidth"]),
        ("CELL_CROP_MARGIN", &["cellCropMargin"]),
        ("UNITS_PER_EM", &["em", "unitsPerEm"]),
        ("EMBOX_BOTTOM_Y", &["em", "emboxBottomY"]),
        ("TICK_LENGTH", &["tick", "length"]),
        ("TICK_LINE_WIDTH", &["tick", "lineWidth"]),
        ("QR_X", &["qr", "x"]),
        ("QR_Y", &["qr", "y"]),
        ("QR_SIZE", &["qr", "size"]),
        ("GRAY_BAR_STEP_SIZE", &["grayBar", "stepSize"]),
        ("GRAY_BAR_LEFT_X", &["grayBar", "leftX"]),
        ("GRAY_BAR_RIGHT_X", &["grayBar", "rightX"]),
        ("GRAY_BAR_TOP_Y", &["grayBar", "topY"]),
        ("GRAY_BAR_BOTTOM_Y", &["grayBar", "bottomY"]),
        ("MARKER_SIZE", &["marker", "size"]),
        ("CENTER_MARKER_X", &["centerMarker", "x"]),
        ("CENTER_MARKER_Y", &["centerMarker", "y"]),
        ("CENTER_MARKER_SIZE", &["centerMarker", "size"]),
    ];
    // (定数名, JSON パス) — usize の個数定数
    let usize_consts: &[(&str, &[&str])] = &[
        ("COLS", &["grid", "cols"]),
        ("ROWS", &["grid", "rows"]),
        ("GRAY_BAR_STEPS", &["grayBar", "steps"]),
        ("SKIPPED_ROW", &["skippedCell", "row"]),
        ("SKIPPED_COL", &["skippedCell", "col"]),
    ];

    let mut out = String::new();
    out.push_str("// 自動生成: src/lib/template/layout.json から cli/build.rs が生成（Issue #147）。\n");
    out.push_str("// このファイルは OUT_DIR に置かれ、layout.rs が include! する。手で編集しない。\n\n");

    let id = get(&["id"]).as_str().expect("layout.json の id が文字列ではありません");
    out.push_str(&format!(
        "/// レイアウト識別子。QR ペイロードの `layout` と照合する\npub const LAYOUT_ID: &str = {id:?};\n\n"
    ));

    for (name, path) in f64_consts {
        out.push_str(&format!("pub const {name}: f64 = {:?};\n", f64_of(path)));
    }
    out.push('\n');
    for (name, path) in usize_consts {
        out.push_str(&format!("pub const {name}: usize = {};\n", usize_of(path)));
    }
    out.push('\n');
    for (name, key) in [
        ("MARKER_TL", "topLeft"),
        ("MARKER_TR", "topRight"),
        ("MARKER_BL", "bottomLeft"),
        ("MARKER_BR", "bottomRight"),
    ] {
        out.push_str(&format!(
            "pub const {name}: MarkerDef = MarkerDef {{ x: {:?}, y: {:?}, filled: {} }};\n",
            f64_of(&["marker", key, "x"]),
            f64_of(&["marker", key, "y"]),
            bool_of(&["marker", key, "filled"]),
        ));
    }

    let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR");
    let dest = std::path::Path::new(&out_dir).join("layout_consts.rs");
    std::fs::write(&dest, out)
        .unwrap_or_else(|e| panic!("layout_consts.rs が書けません ({}): {e}", dest.display()));
}
