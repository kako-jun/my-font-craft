/**
 * 模擬スキャン画像の生成スクリプト
 *
 * テンプレートPDFと同一レイアウトの画像をnode-canvasで生成し、
 * 各マスの黒枠の内側にフォントで文字を描画する。
 * QRコード・四隅マーカー・「使わない」欄も含める（テンプレ v4: モノクロ・黒枠のみ）。
 *
 * 出力:
 * - tests/fixtures/mock-scans/ に正面 PNG（page-NN.png）
 * - tests/fixtures/mock-scans-distorted/ に斜め撮影風バリアント
 *   （page-NN-perspective.png / page-NN-rotated.png / page-NN-combined.png、#109）
 */

import { createCanvas, registerFont } from 'canvas';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

// --- フィクスチャ描画フォントの固定（#111 QA） ---
// 環境フォント（macOS の Hiragino 等）に依存すると、glyph-metrics e2e の
// 絶対値アサーション（bbox 位置・大きさ）が実行環境でフレークする。
// OFL 1.1 の Noto Sans CJK JP Regular を かな+ASCII にサブセットして同梱し、
// 描画フォントを決定的にする（fonts/OFL.txt がライセンス）。
// 出自: notofonts/noto-cjk Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf を
//   pyftsubset --unicodes="U+0020-007E,U+3000-303F,U+3040-309F,U+30A0-30FF"
// でサブセット（96KB）。ファイルが無い場合は registerFont が throw するため、
// 環境フォントへのサイレントフォールバックは起きない。
const FIXTURES_DIR = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_FONT_FAMILY = 'MockScanNotoSansJP';
registerFont(path.join(FIXTURES_DIR, 'fonts', 'NotoSansJP-MockScan.otf'), {
  family: FIXTURE_FONT_FAMILY,
});

// --- レイアウト定数（layout.ts から取得） ---
import {
  PAGE_WIDTH,
  PAGE_HEIGHT,
  MARGIN,
  BODY_START_X,
  BODY_START_Y,
  COLS,
  ROWS,
  COL_WIDTH,
  ROW_HEIGHT,
  CELL_SIZE,
  UNUSED_HEIGHT,
  FRAME_LINE_WIDTH,
  GLYPH_BOX_SIZE,
  BASELINE_TICK_OFFSET,
  TICK_LENGTH,
  TICK_LINE_WIDTH,
  CELL_GAP,
  SAMPLE_WIDTH,
  MARKER_SIZE,
  MARKERS,
  QR_X,
  QR_Y,
  QR_SIZE,
  GRAY_BAR_STEPS,
  GRAY_BAR_STEP_SIZE,
  GRAY_BAR_LEFT_X,
  GRAY_BAR_RIGHT_X,
  GRAY_BAR_TOP_Y,
  GRAY_BAR_BOTTOM_Y,
  CENTER_MARKER_X,
  CENTER_MARKER_Y,
  CENTER_MARKER_SIZE,
  LAYOUT_ID,
  isSkippedCell,
  gridToCharIndex,
} from '../../src/lib/template/layout';

// ひらがな83文字はテンプレート生成と同じ正本（characters.ts）から取得する（二重管理禁止）
import { HIRAGANA, CHARS_PER_PAGE } from '../../src/data/characters';
import { getCellPosition } from '../../src/lib/template/layout';
import { distortPng, DISTORT_VARIANTS, type DistortOptions } from './distort';
import { mulberry32, addSaltPepperNoise, applyLighting } from './postprocess';

// 解像度: 300dpi 相当（mm→pixel 変換）
const DPI = 300;
const MM_TO_PX = DPI / 25.4;
const px = (mmVal: number) => Math.round(mmVal * MM_TO_PX);

const canvasW = px(PAGE_WIDTH);
const canvasH = px(PAGE_HEIGHT);

/**
 * 円形マーカーを描画（generator.ts と同じロジック）
 */
function drawCircleMarker(
  ctx: CanvasRenderingContext2D,
  xMm: number,
  yMm: number,
  sizeMm: number,
  filled: boolean,
) {
  const centerX = px(xMm + sizeMm / 2);
  const centerY = px(yMm + sizeMm / 2);
  const radius = px(sizeMm / 2);

  ctx.fillStyle = '#000000';
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 2;

  ctx.beginPath();
  ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
  if (filled) {
    ctx.fill();
  } else {
    ctx.stroke();
  }
}

/**
 * 中心マーカーを描画（#132フォローアップ）。
 *
 * cli/src/template.rs の draw_center_marker と同一仕様（塗りつぶし四角 + 白アイソレーション
 * 境界）で描く。これまでこのモック生成器は中心マーカーを一切描いておらず、合成フィクスチャが
 * 実テンプレートを忠実に再現していなかった（司令塔判断・#132）。detect_markers の
 * combo_score は中心マーカーヒントが無いとアスペクト・対辺比のみで四隅候補を評価し、
 * 稀にページ内側の別ブロブ（文字の輪ループ等）が実マーカーより高スコアになり得る。
 * これはグリッド描画後（罫線を上書き+白境界で隔離）に呼ぶこと。
 */
function drawCenterMarker(ctx: CanvasRenderingContext2D) {
  const x = px(CENTER_MARKER_X);
  const y = px(CENTER_MARKER_Y);
  const size = px(CENTER_MARKER_SIZE);
  const border = 4; // 白アイソレーション境界（px、cli/src/template.rs と同じ生px値）

  // 周囲の罫線を白で上書きして隔離
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(x - border, y - border, size + border * 2, size + border * 2);
  // 塗りつぶし四角
  ctx.fillStyle = '#000000';
  ctx.fillRect(x, y, size, size);
}

/**
 * 残渣注入バリアント（#110）で各ページの先頭から何文字に残渣を注入するか。
 * e2e（residue-flow.spec.ts）はこの値から要確認フラグの期待文字を計算する。
 */
export const RESIDUE_INJECT_CHARS_PER_PAGE = 5;

/**
 * セルに枠残渣風のノイズを描き込む（#110 品質ゲートの検証用）。
 *
 * Rust 側のセル切り出しは黒枠に吸着してから cell 左上から 0.4mm マージンで crop する（#143）ので、
 * crop 境界（0.4mm）を跨ぐ位置に細い黒線を描くと「セル境界に接触する残渣」になる。
 * - 横線: crop 上端に接触する罫線残渣風（幅8mm、厚み6px）
 * - 縦線: crop 左端に接触する枠残渣風（長さ7mm、厚み6px）
 * - スペック: 内側の 3x3px 黒点（面積フィルタで除去される想定）
 * 黒(#000)で描くのは、罫線残骸除去（輝度150未満は保護）を
 * 意図的にすり抜けさせて「二値化まで生き残る残渣」を再現するため。
 */
function drawCellResidue(ctx: CanvasRenderingContext2D, posX: number, posY: number) {
  ctx.fillStyle = '#000000';
  // 横線: y = 0.2mm 起点・厚み 6px（crop 上端 0.4mm を跨ぎ、crop 内に 3.6px 残る）、x = 3mm から 8mm 分
  ctx.fillRect(px(posX + 3), px(posY + 0.2), px(8), 6);
  // 縦線: x = 0.2mm 起点・厚み 6px（crop 左端 0.4mm を跨ぐ）、y = 4mm から 7mm 分
  ctx.fillRect(px(posX + 0.2), px(posY + 4), 6, px(7));
  // 微小スペック: crop 内側（境界非接触）の 3x3px
  ctx.fillRect(px(posX + 3.0), px(posY + 3.0), 3, 3);
}

/**
 * 「採用されるが有効なグリフを生成できない」セルを描く（#112 / #108）。
 * セル中央を縦断する細い黒線（幅約4px）だけを描く。中央 60% 領域に十分なインクが
 * あるため採用（非空）されるが、線はセル crop 境界に接触する細線なので品質ゲート(#110)で
 * 全除去され、残成分ゼロ = ベクター化結果が空になる。#108 の「黙って欠字」を防ぐため、
 * このセルは review UI に「要確認」として現れなければならない（黙って空グリフにしない）。
 * グリフ本体は描かない（線以外に中央インクを置かない）。
 */
function drawCellEmptyReviewStroke(ctx: CanvasRenderingContext2D, posX: number, posY: number) {
  ctx.fillStyle = '#000000';
  // セル中央 x を、セル上端より上〜下端より下まで縦断（crop 上下端に接触 = 境界接触）
  const strokeW = 4; // px（細線 = ゲートで線残渣として除去される）
  const cx = px(posX + CELL_SIZE / 2) - strokeW / 2;
  ctx.fillRect(cx, px(posY - 0.5), strokeW, px(CELL_SIZE + 1));
}

/**
 * 手書き風の揺らぎをかけてグリフを描く（#113 軸1）。
 * セル中心を軸に、線太さムラ・微小回転・はみ出し・かすれ・薄描きを乗せる。
 * seed でセルごとに決定的に振る（フィクスチャ再現性のため）。
 * 「実写に近いが回復可能」に収めるため強度は中程度に留める:
 * - 回転 ±2°、拡縮 0.94〜1.02（>1 でセルからわずかにはみ出す）
 * - 太さムラ 最大 0.03em（同色の重ね描き1回で太らせ、細らせは基準サイズで表現）
 * - 濃度 0.8〜1.0（薄描き＝かすれ気味）
 * - かすれスペック 0〜2 個（グリフ bbox 内に紙色の小点を置いて筆画を欠けさせる）
 */
function drawGlyphWithJitter(
  ctx: CanvasRenderingContext2D,
  char: string,
  cx: number,
  cy: number,
  baseFontPx: number,
  rand: () => number,
): void {
  const rot = ((rand() - 0.5) * 4 * Math.PI) / 180; // ±2°
  const scale = 0.94 + rand() * 0.08; // 0.94〜1.02（軽いはみ出し）
  const alpha = 0.8 + rand() * 0.2; // 0.8〜1.0（薄描き＝かすれ気味）
  const boldPx = rand() * 0.03 * baseFontPx; // 太さムラ（重ね描きオフセット）

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#000000';
  ctx.globalAlpha = alpha;
  const fontPx = Math.round(baseFontPx * scale);
  ctx.font = `${fontPx}px "${FIXTURE_FONT_FAMILY}"`;
  // 太さムラ: 微小オフセットで1回だけ重ね描き（線幅の不均一を近似）。
  // 過度な重ね描きは隣接する中心マーカーへインクを橋渡しして登録を壊すため控えめに。
  ctx.fillText(char, 0, 0);
  if (boldPx >= 1) {
    ctx.fillText(char, boldPx, 0);
  }
  ctx.restore();

  // かすれ: グリフ bbox 内に紙色の微小スペックを置いて筆画を欠けさせる
  const speckN = Math.floor(rand() * 3); // 0〜2
  const half = (baseFontPx * scale) / 2;
  ctx.save();
  ctx.fillStyle = '#FFFFFF';
  for (let i = 0; i < speckN; i++) {
    const sx = cx + (rand() - 0.5) * half * 1.2;
    const sy = cy + (rand() - 0.5) * half * 1.2;
    ctx.fillRect(Math.round(sx), Math.round(sy), 2, 2);
  }
  ctx.restore();

  ctx.globalAlpha = 1;
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
}

/**
 * 「使わない」欄に書き込みを入れるマスの指定（#142）。値は 1 ページ内の文字インデックス。
 * left = 1つ目のマス（字を書くマス）の欄、right = 2つ目のマス（空欄のマス）の欄に印を付ける。
 */
export interface UnusedMarks {
  left?: Set<number>;
  right?: Set<number>;
}

/** 「使わない」欄に太さ 0.5mm の斜線 2 本（×印）を書く */
function drawUnusedMark(ctx: CanvasRenderingContext2D, posX: number, posY: number) {
  const x0 = posX + 3;
  const x1 = posX + CELL_SIZE - 3;
  const y0 = posY + CELL_SIZE + 0.8;
  const y1 = posY + CELL_SIZE + UNUSED_HEIGHT - 0.8;
  ctx.save();
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = Math.max(2, px(0.5));
  ctx.beginPath();
  ctx.moveTo(px(x0), px(y0));
  ctx.lineTo(px(x1), px(y1));
  ctx.moveTo(px(x1), px(y0));
  ctx.lineTo(px(x0), px(y1));
  ctx.stroke();
  ctx.restore();
}

/**
 * ページ描画のフック（合成テストデータ生成器 #141 用）。
 * 既定の描画（黒の活字・×印）を差し替えたいときだけ渡す。枠・QR・マーカーは常に描かれる。
 */
export interface PageHooks {
  /** 1つ目のマス（字を書くマス）の字を描く。渡すと既定のグリフ描画の代わりに呼ばれる */
  drawGlyph?: (
    ctx: CanvasRenderingContext2D,
    info: { pageIdx: number; charIdx: number; char: string; posX: number; posY: number },
  ) => void;
  /** 各マスの「使わない」欄への書き込み（両マスで呼ばれる。既定の×印とは独立に呼ばれる） */
  drawUnused?: (
    ctx: CanvasRenderingContext2D,
    info: { pageIdx: number; charIdx: number; cellIdx: number; posX: number; posY: number },
  ) => void;
}

/** 描画解像度（300dpi）でのキャンバス寸法。合成生成器が同じ座標系を使うために公開する */
export const PAGE_CANVAS = { width: canvasW, height: canvasH, mmToPx: px };

export async function generatePage(
  pageIdx: number,
  chars: string[],
  residueCharIndices?: Set<number>,
  qrDataOverride?: string,
  emptyReviewCharIndices?: Set<number>,
  glyphJitterSeed?: number,
  skipCornerMarkers?: boolean,
  unusedMarks?: UnusedMarks,
  hooks?: PageHooks,
): Promise<Buffer> {
  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');

  // 白背景
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvasW, canvasH);

  // --- ヘッダー ---
  // タイトル
  ctx.fillStyle = '#000000';
  ctx.font = '28px sans-serif';
  ctx.fillText('MyFontCraft', px(25), px(14));

  // ページ番号
  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  ctx.font = '24px sans-serif';
  ctx.fillText(`Page ${pageIdx + 1}/${totalPages}`, px(80), px(14));

  // QRコード（#91: v:3 + s フラグ必須。mock はひらがなのみ。
  // #147: レイアウト識別子 layout も必須（読み取り側が照合する）。
  // metrics ページは chars ペイロード（#96 リトライPDF形式）で上書きする）
  const qrData =
    qrDataOverride ??
    JSON.stringify({
      p: 'mfc',
      v: 3,
      pg: pageIdx + 1,
      t: totalPages,
      m: 2,
      s: 'h',
      layout: LAYOUT_ID,
    });
  try {
    const qrBuffer = await QRCode.toBuffer(qrData, {
      errorCorrectionLevel: 'M',
      margin: 0,
      width: px(QR_SIZE),
      type: 'png',
    });
    const { createCanvas: _, loadImage } = await import('canvas');
    const qrImg = await loadImage(qrBuffer);
    ctx.drawImage(qrImg as any, px(QR_X), px(QR_Y), px(QR_SIZE), px(QR_SIZE));
  } catch (e) {
    console.warn(`QR generation failed for page ${pageIdx + 1}:`, e);
  }

  // 左右縦グレースケールバー
  const barHeight = GRAY_BAR_BOTTOM_Y - GRAY_BAR_TOP_Y;
  const stepHeight = barHeight / GRAY_BAR_STEPS;
  for (let i = 0; i < GRAY_BAR_STEPS; i++) {
    const intensity = Math.round((i / GRAY_BAR_STEPS) * 255);
    ctx.fillStyle = `rgb(${intensity},${intensity},${intensity})`;
    const y = GRAY_BAR_TOP_Y + i * stepHeight;
    // 左バー
    ctx.fillRect(px(GRAY_BAR_LEFT_X), px(y), px(GRAY_BAR_STEP_SIZE), px(stepHeight));
    // 右バー
    ctx.fillRect(px(GRAY_BAR_RIGHT_X), px(y), px(GRAY_BAR_STEP_SIZE), px(stepHeight));
  }

  // --- 四隅マーカー ---
  // #115: skipCornerMarkers=true では四隅マーカーを描かない（白塗り欠落を再現）。
  // タイトル・マス・文字・QR は通常どおり描くので、探索領域には別ブロブが残る。
  if (!skipCornerMarkers) {
    for (const marker of Object.values(MARKERS)) {
      drawCircleMarker(ctx, marker.x, marker.y, MARKER_SIZE, marker.filled);
    }
  }

  // --- 文字マス ---
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      // 中心マーカーが占有するセルはスキップ
      if (isSkippedCell(row, col)) {
        continue;
      }

      const charIdx = gridToCharIndex(row, col);
      if (charIdx === null || charIdx >= chars.length) {
        continue;
      }
      const char = chars[charIdx];

      // 2つのマス
      for (let cellIdx = 0; cellIdx < 2; cellIdx++) {
        const pos = getCellPosition(row, col, cellIdx);

        // 黒枠（文字を書く枠。内側にガイドは置かない）。線は公称位置を中心に引く
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = px(FRAME_LINE_WIDTH);
        ctx.strokeRect(px(pos.x), px(pos.y), px(CELL_SIZE), px(CELL_SIZE));

        // 「使わない」欄（黒枠のみ・中身は空。枠の直下に隣接）
        ctx.strokeRect(px(pos.x), px(pos.y + CELL_SIZE), px(CELL_SIZE), px(UNUSED_HEIGHT));

        // 「使わない」欄への書き込み（指定されたマスだけ）
        const marks = cellIdx === 0 ? unusedMarks?.left : unusedMarks?.right;
        if (marks?.has(charIdx)) {
          drawUnusedMark(ctx, pos.x, pos.y);
        }
        hooks?.drawUnused?.(ctx, { pageIdx, charIdx, cellIdx, posX: pos.x, posY: pos.y });

        // 英数字用の目盛り（黒枠の外側。テンプレートPDF generator.ts と同じ位置）
        const frameHalf = FRAME_LINE_WIDTH / 2;
        ctx.lineWidth = Math.max(1, px(TICK_LINE_WIDTH));
        const baselineY = px(pos.y + CELL_SIZE - frameHalf - BASELINE_TICK_OFFSET);
        ctx.beginPath();
        ctx.moveTo(px(pos.x - frameHalf - TICK_LENGTH), baselineY);
        ctx.lineTo(px(pos.x - frameHalf), baselineY);
        ctx.stroke();
        const centerTickX = px(pos.x + CELL_SIZE / 2);
        ctx.beginPath();
        ctx.moveTo(centerTickX, px(pos.y - frameHalf - TICK_LENGTH));
        ctx.lineTo(centerTickX, px(pos.y - frameHalf));
        ctx.stroke();

        // --- 文字を描画（1つ目のマスにのみ書く。2つ目は空欄） ---
        if (cellIdx === 0) {
          // 句読点はフォントグリフのインクが極端に小さく、0.75em 描画だと
          // 空マス判定（内側60%で黒2%未満）と 2.1% vs 2.0% の際どい勝負になる。
          // 手書きの句読点はフォントより相対的に大きく書かれるのが実態なので、
          // 1.0em で描いて閾値境界から離す（#111 metrics ページで使用）
          const drawEmptyReview = emptyReviewCharIndices?.has(charIdx) ?? false;
          if (hooks?.drawGlyph) {
            hooks.drawGlyph(ctx, { pageIdx, charIdx, char, posX: pos.x, posY: pos.y });
          } else if (drawEmptyReview) {
            // グリフの代わりに、採用されるがゲートで全除去される細線だけを描く（#112/#108）
            drawCellEmptyReviewStroke(ctx, pos.x, pos.y);
          } else {
            // 句読点はフォントグリフのインクが極端に小さく、0.75em 描画だと
            // 空マス判定（黒2%未満）と際どい勝負になる。手書きの句読点はフォントより
            // 相対的に大きく書かれるのが実態なので、1.0em で描いて閾値境界から離す
            // （#111 metrics ページで使用）。v4（#142）は黒枠の内側全体が字の領域で、
            // フォントの「、」は枠の下端いっぱいに乗るため、手書きで枠の下端に張り付かないよう
            // 0.07em だけ上へ寄せる（ベースラインの少し下〜上に収まる位置）
            const isPunct = '、。'.includes(char);
            const scale = isPunct ? 1.0 : 0.75;
            const fontSize = px(GLYPH_BOX_SIZE * scale);
            const cx = px(pos.x + CELL_SIZE / 2);
            const cy = px(pos.y + CELL_SIZE / 2) - (isPunct ? fontSize * 0.07 : 0);
            if (glyphJitterSeed !== undefined) {
              // 手書き風揺らぎ（#113 軸1）。セルごとに決定的な seed で振る
              const cellRand = mulberry32(glyphJitterSeed * 100003 + charIdx * 131 + pageIdx * 17);
              drawGlyphWithJitter(ctx, char, cx, cy, fontSize, cellRand);
            } else {
              ctx.fillStyle = '#000000';
              // 同梱サブセットフォントのみ指定（フォールバック列挙しない = 環境差を排除）
              ctx.font = `${fontSize}px "${FIXTURE_FONT_FAMILY}"`;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(char, cx, cy);
              ctx.textAlign = 'start';
              ctx.textBaseline = 'alphabetic';
            }
          }

          // 残渣注入バリアント（#110）: 指定文字の記入マスに枠残渣風ノイズを描く
          if (residueCharIndices?.has(charIdx)) {
            drawCellResidue(ctx, pos.x, pos.y);
          }
        }
      }
    }
  }

  // 中心マーカー（グリッド後に描画して罫線を上書き+白境界で隔離。cli/src/template.rs と同順序）
  drawCenterMarker(ctx);

  return canvas.toBuffer('image/png');
}

/**
 * 出力ディレクトリを用意し、既存の PNG を削除する。
 * ページ数や歪みバリアントが減った時に前回生成の stale なフィクスチャが
 * 残留して e2e に混入するのを防ぐ（ZIP 化は「ディレクトリ内の全 PNG」で拾うため）。
 */
function prepareOutputDir(outputDir: string): void {
  fs.mkdirSync(outputDir, { recursive: true });
  for (const entry of fs.readdirSync(outputDir)) {
    if (entry.endsWith('.png')) {
      fs.unlinkSync(path.join(outputDir, entry));
    }
  }
}

export async function generateMockScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const buffer = await generatePage(pageIdx, pageChars);
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(
      `Generated: ${filename} (${pageChars.length} chars: ${pageChars[0]}〜${pageChars[pageChars.length - 1]})`,
    );
  }

  return files;
}

/**
 * 残渣注入バリアントを生成する（#110）。
 * 各ページの先頭 RESIDUE_INJECT_CHARS_PER_PAGE 文字の記入マスに、
 * 枠残渣風の細い黒線・微小スペックを描き込んだ正面画像を出力する。
 * 出力先を分けているのは、正面 e2e（mock-scans/ 全 PNG を ZIP 化）に
 * 残渣画像が混入しないようにするため。
 */
export async function generateResidueScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const residueIndices = new Set(
    Array.from({ length: RESIDUE_INJECT_CHARS_PER_PAGE }, (_, i) => i),
  );
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const buffer = await generatePage(pageIdx, pageChars, residueIndices);
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-residue.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(
      `Generated: ${filename} (residue on ${Math.min(
        RESIDUE_INJECT_CHARS_PER_PAGE,
        pageChars.length,
      )} cells)`,
    );
  }

  return files;
}

/**
 * 「採用されるがグリフを生成できない」セルを注入したバリアントを生成する（#112 / #108）。
 * ページ先頭 1 文字の記入マスに、ゲートで全除去される細線だけを描く。
 * 結果としてそのセルは採用されるがベクター化結果が空 = 要確認として review UI に出る。
 */
export const EMPTY_REVIEW_INJECT_CHARS_PER_PAGE = 1;

export async function generateEmptyReviewScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const injectIndices = new Set(
    Array.from({ length: EMPTY_REVIEW_INJECT_CHARS_PER_PAGE }, (_, i) => i),
  );
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const buffer = await generatePage(pageIdx, pageChars, undefined, undefined, injectIndices);
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-emptyreview.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(
      `Generated: ${filename} (empty-review on ${Math.min(
        EMPTY_REVIEW_INJECT_CHARS_PER_PAGE,
        pageChars.length,
      )} cells)`,
    );
  }

  return files;
}

/**
 * 配置検証（metrics）ページの文字リスト（#111）。
 * セル→em 固定変換の e2e 検証用: 句読点（、。）・小書きかな（っ vs つ、ぁ vs あ）・
 * descender（g/j/p/q/y）・長音（ー）をフォント描画でセルに載せる。
 * QR は #96 リトライPDF形式の `chars` ペイロードで、この配列をそのまま埋め込む。
 * glyph-metrics-flow.spec.ts と共有する（二重管理しない）。
 */
export const METRICS_PAGE_CHARS = [
  '、',
  '。',
  'っ',
  'つ',
  'ぁ',
  'あ',
  'g',
  'j',
  'p',
  'q',
  'y',
  'ー',
];

/**
 * 配置検証ページを生成する（#111）。
 * 出力先を分けているのは、正面 e2e（mock-scans/ 全 PNG を ZIP 化）の
 * ひらがな83文字検証に metrics ページの重複文字（っ つ ぁ あ）を混入させないため。
 */
export async function generateMetricsScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const qrData = JSON.stringify({
    p: 'mfc',
    v: 3,
    pg: 1,
    t: 1,
    m: 2,
    chars: METRICS_PAGE_CHARS,
    layout: LAYOUT_ID,
  });
  const buffer = await generatePage(0, METRICS_PAGE_CHARS, undefined, qrData);
  const filepath = path.join(outputDir, 'page-01-metrics.png');
  fs.writeFileSync(filepath, buffer);
  console.log(`Generated: page-01-metrics.png (${METRICS_PAGE_CHARS.join('')})`);
  return [filepath];
}

/**
 * 正面画像から斜め撮影風の歪みバリアントを生成する（#109）。
 * 出力先を分けているのは、既存の正面 e2e（mock-scans/ 全 PNG を ZIP 化）に
 * 歪み画像が混入しないようにするため。
 */
export async function generateDistortedScans(
  frontalFiles: string[],
  outputDir: string,
): Promise<string[]> {
  prepareOutputDir(outputDir);
  const files: string[] = [];

  for (const frontalPath of frontalFiles) {
    const input = fs.readFileSync(frontalPath);
    const base = path.basename(frontalPath, '.png'); // page-NN
    for (const { suffix, opts } of DISTORT_VARIANTS) {
      const buffer = await distortPng(input, opts);
      const filename = `${base}-${suffix}.png`;
      const filepath = path.join(outputDir, filename);
      fs.writeFileSync(filepath, buffer);
      files.push(filepath);
      console.log(`Generated: ${filename}`);
    }
  }

  return files;
}

// ============================================================================
// #113 実写ループ拡張: 4軸バリエーション
// 方針: 実写に近いが「回復可能」な範囲（完走 or 要確認付き完走が基準）。
// 極端な破壊はしない。複数の中程度フィクスチャで面を張る。
// ============================================================================

/**
 * 軸1: 手書き風揺らぎ（#113）。
 * 全マスのグリフに線太さムラ・微小回転・はみ出し・かすれ・薄描きを乗せた
 * 正面画像を出力する。強度は drawGlyphWithJitter を参照（回復可能な中程度）。
 */
export async function generateJitterScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const buffer = await generatePage(
      pageIdx,
      pageChars,
      undefined,
      undefined,
      undefined,
      0x113 + pageIdx,
    );
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-jitter.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(`Generated: ${filename} (handwriting jitter)`);
  }

  return files;
}

/**
 * 軸2: ノイズ（#113）。
 * 正面画像にごま塩ノイズ + 微小スペックを後処理で乗せる。
 * 罫線/枠残渣は既存 generateResidueScans が担うので重複させない
 * （こちらは面的な塩胡椒・ちり/ほこりクラス）。
 */
export async function generateNoiseScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const frontal = await generatePage(pageIdx, pageChars);
    const buffer = await addSaltPepperNoise(frontal, {
      saltProb: 0.0015,
      pepperProb: 0.0015,
      speckCount: 400,
      seed: 0x0135 + pageIdx,
    });
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-noise.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(`Generated: ${filename} (salt-and-pepper noise)`);
  }

  return files;
}

/**
 * 軸3: 照明（#113）。
 * 正面画像に明度グラデーション + 影の帯 + コントラスト低下を後処理で乗せる。
 * 二値化がインクと紙を分離できる中程度の強度に留める。ページごとに帯位置を変える。
 */
export async function generateLightingScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const frontal = await generatePage(pageIdx, pageChars);
    const buffer = await applyLighting(frontal, {
      gradient: 0.25,
      contrast: 0.8,
      shadowBandCenter: 0.35 + pageIdx * 0.2,
      shadowBandHeight: 0.14,
      shadowBandStrength: 0.78,
    });
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-lighting.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(`Generated: ${filename} (lighting gradient + shadow band)`);
  }

  return files;
}

/**
 * 軸4: 撮影複合（#113）。
 * 台形 + 回転 + 縮小 + 軽ぼかし + 明度ムラを既存の distortPng で複合適用する
 * （distort.ts の複合アプローチに乗せ、再発明しない）。強度は個々の歪みより
 * 控えめにして「複合しても回復可能」に収める。
 */
const CAPTURE_COMPOSITE_OPTS: DistortOptions = {
  rotateDeg: 2,
  trapezoid: 0.03,
  // 縮小 + 軽ぼかしの複合。0.9 まで縮めると QR モジュール解像度が落ちて
  // ぼかしと重なった時に読めなくなる。既存 combined(scale 0.92)+blur が通ることを
  // 踏まえ、QR モジュール解像度に余裕を持たせて 0.93 に設定する。
  scale: 0.93,
  padding: 200,
  brightnessGradient: 0.12,
  blur: true,
};

export async function generateCaptureScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const frontal = await generatePage(pageIdx, pageChars);
    // ページごとに回転方向を反転させて片寄りを避ける
    const opts = { ...CAPTURE_COMPOSITE_OPTS, rotateDeg: pageIdx % 2 === 0 ? 2 : -2 };
    const buffer = await distortPng(frontal, opts);
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-capture.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(`Generated: ${filename} (capture composite)`);
  }

  return files;
}

/**
 * マーカー欠落バリアント（#115）。
 * タイトル・マス・文字・QR など印刷内容はすべて描くが、四隅の登録マーカーだけを
 * 描かない（実運用の「四隅マーカーを白塗りしてしまった」再現）。中心マーカーは
 * 元々フィクスチャに描かれていないので触らない。
 *
 * 期待挙動: detect_markers は探索領域内の別ブロブ（タイトル文字・罫線角）を拾うが、
 * validate_marker_quad（#115）が組み上がった四角形の幾何破綻を検出して marker 段階で
 * Err を返す → UI は「QR不鮮明」ではなくマーカー段階の撮影ガイドを表示する。
 */
export async function generateMarkerMissingScans(outputDir: string): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);

    const buffer = await generatePage(
      pageIdx,
      pageChars,
      undefined,
      undefined,
      undefined,
      undefined,
      true, // skipCornerMarkers
    );
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-marker-missing.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(`Generated: ${filename} (corner markers omitted, content present)`);
  }

  return files;
}

/**
 * 「使わない」印バリアント（#142）。
 * - 'some': 各ページ先頭 UNUSED_EXCLUDED_CHARS_PER_PAGE 文字の字ありマス（左）の欄に印を付ける
 *   （= 除外される字）。さらに各ページの次の1文字は「字なしの右マス」の欄にだけ印を付ける
 *   （= 候補なしの印は無視され、左の字が普通に採用される）。
 * - 'all': 全文字の字ありマス（左）の欄に印を付ける（= 採用0字）。
 */
export const UNUSED_EXCLUDED_CHARS_PER_PAGE = 3;

export async function generateUnusedMarkScans(
  outputDir: string,
  mode: 'some' | 'all',
): Promise<string[]> {
  prepareOutputDir(outputDir);

  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const files: string[] = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const start = pageIdx * CHARS_PER_PAGE;
    const pageChars = HIRAGANA.slice(start, start + CHARS_PER_PAGE);
    const marks: UnusedMarks =
      mode === 'all'
        ? { left: new Set(pageChars.map((_, i) => i)) }
        : {
            left: new Set(Array.from({ length: UNUSED_EXCLUDED_CHARS_PER_PAGE }, (_, i) => i)),
            right: new Set([UNUSED_EXCLUDED_CHARS_PER_PAGE]),
          };

    const buffer = await generatePage(
      pageIdx,
      pageChars,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      marks,
    );
    const filename = `page-${String(pageIdx + 1).padStart(2, '0')}-unused-${mode}.png`;
    const filepath = path.join(outputDir, filename);
    fs.writeFileSync(filepath, buffer);
    files.push(filepath);
    console.log(`Generated: ${filename} (unused marks: ${mode})`);
  }

  return files;
}

// CLI から直接実行された場合
if (
  process.argv[1]?.endsWith('generate-mock-scans.ts') ||
  process.argv[1]?.endsWith('generate-mock-scans.js')
) {
  const fixturesDir = import.meta.dirname ?? path.dirname(process.argv[1]);
  const outDir = path.join(fixturesDir, 'mock-scans');
  const distortedDir = path.join(fixturesDir, 'mock-scans-distorted');
  const residueDir = path.join(fixturesDir, 'mock-scans-residue');
  const emptyReviewDir = path.join(fixturesDir, 'mock-scans-emptyreview');
  const metricsDir = path.join(fixturesDir, 'mock-scans-metrics');
  const jitterDir = path.join(fixturesDir, 'mock-scans-jitter');
  const noiseDir = path.join(fixturesDir, 'mock-scans-noise');
  const lightingDir = path.join(fixturesDir, 'mock-scans-lighting');
  const captureDir = path.join(fixturesDir, 'mock-scans-capture');
  const markerMissingDir = path.join(fixturesDir, 'mock-scans-marker-missing');
  const unusedSomeDir = path.join(fixturesDir, 'mock-scans-unused-some');
  const unusedAllDir = path.join(fixturesDir, 'mock-scans-unused-all');
  generateMockScans(outDir)
    .then((files) => generateDistortedScans(files, distortedDir).then((d) => [...files, ...d]))
    .then((files) => generateResidueScans(residueDir).then((r) => [...files, ...r]))
    .then((files) => generateEmptyReviewScans(emptyReviewDir).then((r) => [...files, ...r]))
    .then((files) => generateMetricsScans(metricsDir).then((m) => [...files, ...m]))
    .then((files) => generateJitterScans(jitterDir).then((j) => [...files, ...j]))
    .then((files) => generateNoiseScans(noiseDir).then((n) => [...files, ...n]))
    .then((files) => generateLightingScans(lightingDir).then((l) => [...files, ...l]))
    .then((files) => generateCaptureScans(captureDir).then((c) => [...files, ...c]))
    .then((files) => generateMarkerMissingScans(markerMissingDir).then((m) => [...files, ...m]))
    .then((files) => generateUnusedMarkScans(unusedSomeDir, 'some').then((u) => [...files, ...u]))
    .then((files) => generateUnusedMarkScans(unusedAllDir, 'all').then((u) => [...files, ...u]))
    .then((files) => {
      console.log(`\nDone! Generated ${files.length} mock scan images.`);
    })
    .catch((e) => {
      // 失敗を握りつぶすと test:e2e が古いフィクスチャのまま走ってしまうため、
      // 原因を出力して非0で終了する
      console.error('mock scan generation failed:', e);
      process.exitCode = 1;
    });
}
