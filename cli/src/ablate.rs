// アブレーション用の段無効化（#144）。
//
// cargo feature `ablate` を付けてビルドしたときだけ、段名を指定して処理段を 1 つずつ無効にできる。
// feature なし（本番の既定）では `off` が常に false を返す const fn で、呼び出し側の分岐は最適化で消える。
// 使い方: `wasm-pack build ... -- --features ablate` でビルドし、JS から `set_disabled_stages("tps,wb")`。
// 段名の一覧と意味は docs/image-processing.md「アブレーション」を参照。

#[cfg(feature = "ablate")]
mod imp {
    use std::cell::RefCell;
    use std::collections::HashSet;

    thread_local! {
        static OFF: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    }

    /// カンマ区切りの段名で、無効にする段を置き換える（空文字で全段有効に戻す）
    pub fn set(list: &str) {
        OFF.with(|s| {
            *s.borrow_mut() = list
                .split(',')
                .map(|x| x.trim())
                .filter(|x| !x.is_empty())
                .map(String::from)
                .collect();
        });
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
