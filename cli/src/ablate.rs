// アブレーション用の段無効化（#144）。
//
// cargo feature `ablate` を付けてビルドしたときだけ、段名を指定して処理段を 1 つずつ無効にできる。
// feature なし（本番の既定）では `off` が常に false を返す const fn で、呼び出し側の分岐は最適化で消える。
// 使い方: `wasm-pack build ... -- --features ablate` でビルドし、JS から `set_disabled_stages("tps,wb")`。
// 段名の一覧と意味は docs/image-processing.md「処理段の一覧とアブレーション」を参照
// （段を足す・外すときは STAGES とそのドキュメントを一緒に直す）。

/// 無効にできる段名（feature の有無にかかわらず一覧は同じ）
#[cfg(feature = "ablate")]
pub const STAGES: &[&str] = &[
    "bg_mask",
    "center_hint",
    "refine_iter",
    "tps",
    "ortho",
    "wb",
    "shadow",
    "paper_norm",
    "erase_grid",
    "frame_snap",
    "moire",
    "clahe",
    "quality_gate",
];

#[cfg(feature = "ablate")]
mod imp {
    use super::STAGES;
    use std::cell::RefCell;
    use std::collections::HashSet;

    thread_local! {
        static OFF: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    }

    /// カンマ区切りの段名で、無効にする段を置き換える（空文字で全段有効に戻す）。
    /// 未知の段名はエラー（タイプミスで「無効にしたつもり」の測定にならないように）。
    /// エラーのときは現在の設定を変えない
    pub fn set(list: &str) -> Result<(), String> {
        let names: Vec<&str> = list
            .split(',')
            .map(|x| x.trim())
            .filter(|x| !x.is_empty())
            .collect();
        if let Some(bad) = names.iter().find(|n| !STAGES.contains(n)) {
            return Err(format!(
                "未知の段名: {bad}（使える段名: {}）",
                STAGES.join(", ")
            ));
        }
        OFF.with(|s| *s.borrow_mut() = names.into_iter().map(String::from).collect());
        Ok(())
    }

    pub fn off(stage: &str) -> bool {
        OFF.with(|s| s.borrow().contains(stage))
    }
}

#[cfg(feature = "ablate")]
pub use imp::{off, set};

/// 本番ビルドでは常に false（段は無効化されない）
#[cfg(not(feature = "ablate"))]
#[inline(always)]
pub const fn off(_stage: &str) -> bool {
    false
}

#[cfg(all(test, feature = "ablate"))]
mod tests {
    use super::*;

    #[test]
    fn set_disables_known_stages_and_clears() {
        set("tps, wb").unwrap();
        assert!(off("tps"));
        assert!(off("wb"));
        assert!(!off("shadow"));
        set("").unwrap();
        assert!(!off("tps"));
    }

    #[test]
    fn set_rejects_unknown_stage_and_keeps_previous() {
        set("tps").unwrap();
        let err = set("tps,tpz").unwrap_err();
        assert!(err.contains("tpz"), "エラーに誤った段名が出る: {err}");
        assert!(off("tps"), "エラーのときは設定を変えない");
        set("").unwrap();
    }

    #[test]
    fn every_off_call_site_uses_a_known_stage() {
        // ソース中の ablate::off("...") の段名がすべて STAGES にあること（STAGES との食い違い防止）
        for src in [
            include_str!("pipeline.rs"),
            include_str!("cell.rs"),
            include_str!("vectorizer.rs"),
            include_str!("frame.rs"),
        ] {
            for part in src.split("ablate::off(\"").skip(1) {
                let name = part.split('"').next().unwrap();
                assert!(STAGES.contains(&name), "STAGES に無い段名: {name}");
            }
        }
    }
}
