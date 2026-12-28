/// WASM エントリポイント（#[wasm_bindgen] 付き公開関数）
use wasm_bindgen::prelude::*;
use crate::pipeline;

/// ビルド時に build.rs から埋め込まれる識別子
pub const BUILD_GIT_SHA: &str = env!("MFC_BUILD_GIT_SHA");
pub const BUILD_UNIX_TS: &str = env!("MFC_BUILD_UNIX_TS");

/// WASM初期化（パニックフック設定）
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

/// ビルド識別情報を JSON 文字列で返す
/// JS 側: `{"sha":"abc1234","unixTs":"1713340000"}`（unixTs は秒単位の文字列）
#[wasm_bindgen]
pub fn build_info() -> String {
    serde_json::json!({
        "sha": BUILD_GIT_SHA,
        "unixTs": BUILD_UNIX_TS,
    })
    .to_string()
}

/// 画像バイト列を受け取り、処理結果をJSONで返す
///
/// 入力: JPEG/PNGの生バイト列
/// 出力: ProcessResult をJSON化した JsValue
///
/// Option の None は null としてシリアライズする（serialize_missing_as_null）。
/// 既定では undefined になり、TS 側の型宣言（`layout_error: string | null` 等）と
/// 食い違ううえ、「フィールド自体が無い＝古い wasm ビルド」と区別できなくなる
/// （stale wasm ガード #110 / #147 が現行ビルドでも誤発火する）。
/// フィールドの欠落（undefined）は古いビルドの出力だけに現れる。
#[wasm_bindgen]
pub fn process_image(image_bytes: &[u8]) -> Result<JsValue, JsValue> {
    use serde::Serialize;
    let result = pipeline::process_image_bytes(image_bytes)
        .map_err(|e| JsValue::from_str(&e))?;
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true);
    result
        .serialize(&serializer)
        .map_err(|e| JsValue::from_str(&format!("シリアライズエラー: {e}")))
}

/// アブレーション検証用: カンマ区切りの段名で処理段を無効にする（feature `ablate` のビルドだけに存在）
#[cfg(feature = "ablate")]
#[wasm_bindgen]
pub fn set_disabled_stages(list: &str) -> Result<(), JsValue> {
    crate::ablate::set(list).map_err(|e| JsValue::from_str(&e))
}
