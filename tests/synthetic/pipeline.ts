/**
 * アプリと同じ経路で TTF を作る（#149）。
 *
 * アプリ（src/pages/Upload.tsx）は 画像 → processImages（WASM）→ グリフのベクター → buildFont の順に流す。
 * ここでも同じ関数をそのまま呼ぶ。Node では WASM をブラウザの fetch でなく initSync で先に初期化する
 * だけが違い（以後 loader.ts の initWasm は初期化済みとして素通りする）、コードは同じ。
 */

import { buildFont, type FontOptions, type VectorGlyph } from '../../src/lib/font/builder';
import { processImages, type ProcessMessage } from '../../src/lib/scanner/processor';
import { initWasmForNode } from './measure';
import type { RenderedCase } from './render';

export interface AppRouteResult {
  ttf: ArrayBuffer;
  glyphs: VectorGlyph[];
  /** processImages が出した警告・エラー（ページ単位の失敗など） */
  messages: ProcessMessage[];
}

/** scanLog などの診断ログ（1 ページ数百行）を黙らせて fn を実行する。例外は握りつぶさない */
export async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
    error: console.error,
  };
  console.log = console.info = console.warn = console.debug = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}

/** head の created/modified に入れる固定時刻（2026-01-01 00:00:00 UTC の Unix 秒 × 1000） */
export const FIXED_TIME_MS = Date.UTC(2026, 0, 1);

/**
 * buildFont を、TTF のバイト列が決定論になるよう時刻を固定して呼ぶ。
 * opentype.js は head テーブルの modified（と created）に現在時刻を入れるため、そのままでは
 * 同じグリフでも実行のたびにバイト列が変わる。src の挙動は変えず、呼び出し中だけ
 * Date.prototype.getTime を固定する（buildFont の本体は同期処理で、他に時刻を使わない）。
 */
export async function buildFontDeterministic(opts: FontOptions): Promise<ArrayBuffer> {
  const orig = Date.prototype.getTime;
  Date.prototype.getTime = () => FIXED_TIME_MS;
  try {
    return await buildFont(opts);
  } finally {
    Date.prototype.getTime = orig;
  }
}

export async function runAppRoute(
  pages: RenderedCase[],
  familyName: string,
): Promise<AppRouteResult> {
  await initWasmForNode();
  const files = pages.map((rc) => {
    const ext = rc.image.ext;
    return new File(
      [new Uint8Array(rc.image.bytes)],
      `${rc.spec.id}-p${rc.spec.pageIdx + 1}.${ext}`,
      {
        type: ext === 'jpg' ? 'image/jpeg' : 'image/png',
      },
    );
  });
  const messages: ProcessMessage[] = [];
  const result = await quiet(() =>
    processImages(files, {
      onPageStart: () => {},
      onMessage: (m) => messages.push(m),
    }),
  );
  const ttf = await quiet(() => buildFontDeterministic({ familyName, glyphs: result.glyphs }));
  return { ttf, glyphs: result.glyphs, messages };
}
