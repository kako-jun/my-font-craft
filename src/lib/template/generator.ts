import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import QRCode from 'qrcode';
import {
  mm,
  PAGE_WIDTH,
  PAGE_HEIGHT,
  COLS,
  ROWS,
  CELL_SIZE,
  UNUSED_HEIGHT,
  FRAME_LINE_WIDTH,
  BASELINE_TICK_OFFSET,
  TICK_LENGTH,
  TICK_LINE_WIDTH,
  QR_X,
  QR_Y,
  QR_SIZE,
  GRAY_BAR_STEPS,
  GRAY_BAR_STEP_SIZE,
  GRAY_BAR_LEFT_X,
  GRAY_BAR_RIGHT_X,
  GRAY_BAR_TOP_Y,
  GRAY_BAR_BOTTOM_Y,
  MARKERS,
  MARGIN,
  MARKER_SIZE,
  SAMPLE_WIDTH,
  CENTER_MARKER_X,
  CENTER_MARKER_Y,
  CENTER_MARKER_SIZE,
  LAYOUT_ID,
  isSkippedCell,
  gridToCharIndex,
  getCellPosition,
  getSamplePosition,
} from './layout';
import {
  CHARS_PER_PAGE,
  buildCharListFromSelection,
  selectionToFlag,
  type CharSelection,
} from '../../data/characters';
import { getTriviaForPage } from '../../data/trivia';

export interface TemplateOptions {
  fontName: string;
  includeHiragana: boolean;
  includeKatakana: boolean;
  includeKanji: boolean;
  includeAlphaNum: boolean;
}

/** 「使わない」欄のラベル（各マスの見本字の下に置く） */
export const UNUSED_LABEL = '使わない';

export const TEMPLATE_WRITE_GUIDE =
  '記入方法: 黒枠いっぱいに文字を書く ／ 使わない字は、下の「使わない」欄に何か書く（任意・形は自由）';

export function buildTemplateTitle(fontName: string): string {
  const normalized = fontName.trim();
  return normalized ? `MyFontCraft — "${normalized}"` : 'MyFontCraft';
}

function optionsToSelection(opts: TemplateOptions): CharSelection {
  return {
    hiragana: opts.includeHiragana,
    katakana: opts.includeKatakana,
    alphanum: opts.includeAlphaNum,
    kanji: opts.includeKanji,
  };
}

// 任意の文字リストからリトライ用テンプレートPDFを生成
// QRコードに文字リストを埋め込み、スキャン時にページ番号ではなく文字リストで識別
//
// QR ペイロード: `s` は付けず `chars` 配列を載せる（Issue #96 で scanner 側が `chars` を優先処理）。
// 文字数が CHARS_PER_PAGE を超えると複数ページ化され、各ページに当該ページぶんの chars が載る。
export async function generateRetryTemplatePDF(
  chars: string[],
  fontName: string,
): Promise<Uint8Array> {
  return generateTemplatePDFFromChars(chars, fontName, true, null);
}

export async function generateTemplatePDF(opts: TemplateOptions): Promise<Uint8Array> {
  const selection = optionsToSelection(opts);
  const chars = buildCharListFromSelection(selection);
  return generateTemplatePDFFromChars(chars, opts.fontName, false, selection);
}

async function generateTemplatePDFFromChars(
  chars: string[],
  fontName: string,
  includeCharsInQR: boolean,
  selection: CharSelection | null,
): Promise<Uint8Array> {
  const totalPages = Math.ceil(chars.length / CHARS_PER_PAGE);
  const pdfDoc = await PDFDocument.create();

  // フォント埋め込み（見本文字用 — ASCII のみ対応、日本語は後で対処）
  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // 説明1行と「使わない」ラベルは全ページ共通なので1回だけ画像化して埋め込む
  let guideEmbed: Awaited<ReturnType<PDFDocument['embedPng']>> | null = null;
  let guideWidthMm = 0;
  const guideHeightMm = 4;
  const guideImage = await renderTextToImage(TEMPLATE_WRITE_GUIDE, 7);
  if (guideImage) {
    guideEmbed = await pdfDoc.embedPng(guideImage.data);
    guideWidthMm = (guideImage.widthPx / guideImage.heightPx) * guideHeightMm;
  }
  let labelEmbed: Awaited<ReturnType<PDFDocument['embedPng']>> | null = null;
  let labelWidthMm = 0;
  const labelHeightMm = 2.2;
  const labelImage = await renderTextToImage(UNUSED_LABEL, 6);
  if (labelImage) {
    labelEmbed = await pdfDoc.embedPng(labelImage.data);
    labelWidthMm = (labelImage.widthPx / labelImage.heightPx) * labelHeightMm;
  }

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const page = pdfDoc.addPage([mm(PAGE_WIDTH), mm(PAGE_HEIGHT)]);
    const pageChars = chars.slice(pageIdx * CHARS_PER_PAGE, (pageIdx + 1) * CHARS_PER_PAGE);

    // PDF座標系は左下原点なので変換ヘルパー
    const toY = (mmY: number) => mm(PAGE_HEIGHT) - mm(mmY);

    // --- ヘッダー ---
    // タイトル + フォント名（1行にまとめて同じフォント・サイズで描画）
    const normalizedFontName = fontName.trim();
    const titleText = buildTemplateTitle(normalizedFontName);
    // ASCII文字はHelveticaで直接描画
    const titleIsAscii = /^[\x20-\x7E]*$/.test(titleText);
    if (titleIsAscii) {
      page.drawText(titleText, {
        x: mm(25),
        y: toY(14),
        size: 10,
        font: helvetica,
        color: rgb(0, 0, 0),
      });
    } else {
      // 日本語フォント名の場合: タイトル部分はHelvetica、フォント名はCanvas→PNG
      page.drawText('MyFontCraft', {
        x: mm(25),
        y: toY(14),
        size: 10,
        font: helvetica,
        color: rgb(0, 0, 0),
      });
      const fnLabel = `— "${normalizedFontName}"`;
      const fnImage = await renderTextToImage(fnLabel, 10);
      if (fnImage) {
        const fnEmbed = await pdfDoc.embedPng(fnImage.data);
        // タイトル幅を測定して直後に配置
        const titleWidth = helvetica.widthOfTextAtSize('MyFontCraft ', 10);
        const fnHeightMm = 4.2; // Helvetica size:10 と同等の見た目高さ
        const fnWidthMm = (fnImage.widthPx / fnImage.heightPx) * fnHeightMm;
        page.drawImage(fnEmbed, {
          x: mm(25) + titleWidth,
          y: toY(14.8),
          width: mm(Math.min(fnWidthMm, 80)),
          height: mm(fnHeightMm),
        });
      }
    }

    // ページ番号（右寄せ）
    const pageNumText = `Page ${pageIdx + 1} / ${totalPages}`;
    const pageNumWidth = helvetica.widthOfTextAtSize(pageNumText, 9);
    const rightEdge = mm(PAGE_WIDTH - MARGIN); // 右余白の内側
    page.drawText(pageNumText, {
      x: rightEdge - pageNumWidth,
      y: toY(14),
      size: 9,
      font: helvetica,
      color: rgb(0, 0, 0),
    });

    // 雑学コメント（ヘッダー2行目、Canvas→PNG→PDF埋め込み）
    const triviaText = getTriviaForPage(pageIdx, pageChars, totalPages);
    const triviaImage = await renderTextToImage(triviaText, 6);
    if (triviaImage) {
      const triviaEmbed = await pdfDoc.embedPng(triviaImage.data);
      // アスペクト比を保って高さ4mmに収める
      const triviaHeightMm = 4;
      const triviaWidthMm = (triviaImage.widthPx / triviaImage.heightPx) * triviaHeightMm;
      // 右寄せ: ページ番号の右端に揃える。右上マーカー(x=201)と重ならないよう制限
      const maxWidthMm = 199 - MARGIN - 25; // マーカー左端(201)-2mm余白 - 左余白(10) - タイトル領域(25) = 164mm
      const clampedWidthMm = Math.min(triviaWidthMm, maxWidthMm);
      const clampedHeightMm =
        clampedWidthMm < triviaWidthMm
          ? triviaHeightMm * (clampedWidthMm / triviaWidthMm)
          : triviaHeightMm;
      // ページ番号(14mm)の下に配置。画像の上端が17mmになるよう下端を計算
      const triviaTopMm = 17;
      const triviaBottomMm = triviaTopMm + clampedHeightMm;
      // 右上マーカー(x=201)の左に収まるよう配置
      const triviaRightEdge = mm(199); // マーカーとの間に2mm余白
      page.drawImage(triviaEmbed, {
        x: triviaRightEdge - mm(clampedWidthMm),
        y: toY(triviaBottomMm),
        width: mm(clampedWidthMm),
        height: mm(clampedHeightMm),
      });
    }

    // QRコード (v:3 — Issue #91: 文字セット選択情報 `s` を追加、
    // Issue #147: レイアウト識別子 `layout` を追加。読み取り側が照合し、
    // 不一致・欠落はそのページをエラーにする)
    const qrPayload: Record<string, unknown> = {
      p: 'mfc',
      v: 3,
      pg: pageIdx + 1,
      t: totalPages,
      m: 2,
      layout: LAYOUT_ID,
    };
    if (selection) {
      qrPayload.s = selectionToFlag(selection);
    }
    // リトライ用テンプレートでは文字リストをQRに埋め込む
    if (includeCharsInQR) {
      qrPayload.chars = pageChars;
    }
    const qrData = JSON.stringify(qrPayload);
    try {
      const qrDataUrl = await QRCode.toDataURL(qrData, {
        errorCorrectionLevel: 'H',
        margin: 0,
        width: 256,
      });
      const qrImageBytes = Uint8Array.from(atob(qrDataUrl.split(',')[1]), (c) => c.charCodeAt(0));
      const qrImage = await pdfDoc.embedPng(qrImageBytes);
      page.drawImage(qrImage, {
        x: mm(QR_X),
        y: toY(QR_Y + QR_SIZE),
        width: mm(QR_SIZE),
        height: mm(QR_SIZE),
      });
    } catch {
      // QRコード生成失敗時はスキップ（データが大きすぎる場合など）
    }

    // 記入ガイド（テンプレ冒頭。ヘッダー3行目に1行で説明する）
    // 配置領域: x=12..(max 195), y=22.5..26.5（高さ4mm固定）。雑学コメント(y=17..21)の下、
    // 本文開始 y=28 より上、左右の上マーカー(y<=11)とは重ならない
    if (guideEmbed) {
      const clampedW = Math.min(guideWidthMm, 183);
      const clampedH = guideHeightMm * (clampedW / guideWidthMm);
      page.drawImage(guideEmbed, {
        x: mm(12),
        y: toY(22.5 + clampedH),
        width: mm(clampedW),
        height: mm(clampedH),
      });
    }

    // --- 四隅マーカー ---
    for (const [, marker] of Object.entries(MARKERS)) {
      drawCircleMarker(page, mm(marker.x), toY(marker.y), mm(MARKER_SIZE), marker.filled);
    }

    // 左右縦グレースケールバー
    const barHeight = GRAY_BAR_BOTTOM_Y - GRAY_BAR_TOP_Y;
    const stepHeight = barHeight / GRAY_BAR_STEPS;
    for (let i = 0; i < GRAY_BAR_STEPS; i++) {
      const intensity = i / GRAY_BAR_STEPS; // 0=黒, 0.9=ほぼ白
      const y = GRAY_BAR_TOP_Y + i * stepHeight;
      // 左バー
      page.drawRectangle({
        x: mm(GRAY_BAR_LEFT_X),
        y: toY(y + stepHeight),
        width: mm(GRAY_BAR_STEP_SIZE),
        height: mm(stepHeight),
        color: rgb(intensity, intensity, intensity),
      });
      // 右バー
      page.drawRectangle({
        x: mm(GRAY_BAR_RIGHT_X),
        y: toY(y + stepHeight),
        width: mm(GRAY_BAR_STEP_SIZE),
        height: mm(stepHeight),
        color: rgb(intensity, intensity, intensity),
      });
    }

    // --- 本文：文字マス ---
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        // 中心マーカーが占有するセルはスキップ
        if (isSkippedCell(row, col)) continue;

        const charIndex = gridToCharIndex(row, col);
        if (charIndex === null || charIndex >= pageChars.length) continue;
        const char = pageChars[charIndex];

        // 見本文字（Canvas APIで描画→画像としてPDFに埋め込み）
        const sample = getSamplePosition(row, col);
        const charCode = char.charCodeAt(0);
        if (charCode < 128) {
          // ASCII文字はフォントで直接描画
          page.drawText(char, {
            x: mm(sample.x + 2),
            y: toY(sample.y + 14),
            size: 12,
            font: helvetica,
            color: rgb(0, 0, 0),
          });
        } else {
          // 日本語文字はCanvas→PNG→PDF埋め込み
          const charImage = await renderCharToImage(char);
          if (charImage) {
            const pngImage = await pdfDoc.embedPng(charImage);
            const charSize = SAMPLE_WIDTH;
            const charY = sample.y + (CELL_SIZE - charSize) / 2;
            page.drawImage(pngImage, {
              x: mm(sample.x),
              y: toY(charY + charSize),
              width: mm(charSize),
              height: mm(charSize),
            });
          }
        }

        // 「使わない」ラベル（見本字の下、欄と同じ高さ。欄の外）
        if (labelEmbed) {
          page.drawImage(labelEmbed, {
            x: mm(sample.x),
            y: toY(sample.y + CELL_SIZE + (UNUSED_HEIGHT - labelHeightMm) / 2 + labelHeightMm),
            width: mm(Math.min(labelWidthMm, SAMPLE_WIDTH)),
            height: mm(labelHeightMm),
          });
        }

        // 2つのマス
        for (let cellIdx = 0; cellIdx < 2; cellIdx++) {
          const pos = getCellPosition(row, col, cellIdx);
          const black = rgb(0, 0, 0);

          // 黒枠（文字を書く枠。内側全体がグリフ。内側にガイドは置かない）
          page.drawRectangle({
            x: mm(pos.x),
            y: toY(pos.y + CELL_SIZE),
            width: mm(CELL_SIZE),
            height: mm(CELL_SIZE),
            borderColor: black,
            borderWidth: mm(FRAME_LINE_WIDTH),
          });

          // 「使わない」欄（黒枠のみ・中身は空。枠の直下に隣接）
          page.drawRectangle({
            x: mm(pos.x),
            y: toY(pos.y + CELL_SIZE + UNUSED_HEIGHT),
            width: mm(CELL_SIZE),
            height: mm(UNUSED_HEIGHT),
            borderColor: black,
            borderWidth: mm(FRAME_LINE_WIDTH),
          });

          // 英数字用の目盛り（黒枠の外側。切り出しに入らない位置）
          // ベースライン: 枠の左外、枠の内側下端から BASELINE_TICK_OFFSET 上
          const frameOuter = FRAME_LINE_WIDTH / 2;
          const baselineY = pos.y + CELL_SIZE - frameOuter - BASELINE_TICK_OFFSET;
          page.drawLine({
            start: { x: mm(pos.x - frameOuter - TICK_LENGTH), y: toY(baselineY) },
            end: { x: mm(pos.x - frameOuter), y: toY(baselineY) },
            color: black,
            thickness: mm(TICK_LINE_WIDTH),
          });
          // センター: 枠の上外、枠の水平中央
          const centerX = pos.x + CELL_SIZE / 2;
          page.drawLine({
            start: { x: mm(centerX), y: toY(pos.y - frameOuter - TICK_LENGTH) },
            end: { x: mm(centerX), y: toY(pos.y - frameOuter) },
            color: black,
            thickness: mm(TICK_LINE_WIDTH),
          });
        }
      }
    }

    // --- 中心マーカー ---
    // 白い境界（1mm）で周囲をクリアし、6mm × 6mm の黒い塗りつぶし四角を描画
    const cmBorder = 1; // mm
    page.drawRectangle({
      x: mm(CENTER_MARKER_X - cmBorder),
      y: toY(CENTER_MARKER_Y + CENTER_MARKER_SIZE + cmBorder),
      width: mm(CENTER_MARKER_SIZE + cmBorder * 2),
      height: mm(CENTER_MARKER_SIZE + cmBorder * 2),
      color: rgb(1, 1, 1),
    });
    page.drawRectangle({
      x: mm(CENTER_MARKER_X),
      y: toY(CENTER_MARKER_Y + CENTER_MARKER_SIZE),
      width: mm(CENTER_MARKER_SIZE),
      height: mm(CENTER_MARKER_SIZE),
      color: rgb(0, 0, 0),
    });
  }

  return pdfDoc.save();
}

// 日本語文字をCanvas APIで描画してPNG画像のバイト列を返す
async function renderCharToImage(char: string): Promise<Uint8Array | null> {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000000';
  ctx.font = `${size * 0.75}px serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(char, size / 2, size / 2);

  const dataUrl = canvas.toDataURL('image/png');
  const base64 = dataUrl.split(',')[1];
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

// テキスト（日本語対応）をCanvas APIで描画してPNG画像のバイト列を返す
async function renderTextToImage(
  text: string,
  fontSizePt: number,
): Promise<{ data: Uint8Array; widthPx: number; heightPx: number } | null> {
  if (typeof document === 'undefined') return null;

  // 仮canvasでテキスト幅を測定
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = 1;
  measureCanvas.height = 1;
  const measureCtx = measureCanvas.getContext('2d');
  if (!measureCtx) return null;

  const fontSizePx = fontSizePt * 4; // 高解像度化
  measureCtx.font = `${fontSizePx}px sans-serif`;
  const metrics = measureCtx.measureText(text);
  const width = Math.ceil(metrics.width) + 4;
  const height = Math.ceil(fontSizePx * 1.4);

  // 本描画
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // 透明背景ではなく白背景（PDF埋め込み時に背景が見えないように）
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#666666'; // グレーで控えめに
  ctx.font = `${fontSizePx}px sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 2, height / 2);

  const dataUrl = canvas.toDataURL('image/png');
  const base64 = dataUrl.split(',')[1];
  const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return { data, widthPx: width, heightPx: height };
}

// 円形マーカー（塗りつぶし / 枠線のみ）
// x, y はバウンディングボックス左上のPDF座標（左下原点）
// PDF座標では y が上方向に増加するため、y はボックス上端（＝大きい値）
function drawCircleMarker(
  page: ReturnType<PDFDocument['addPage']>,
  x: number,
  y: number,
  size: number,
  filled: boolean,
) {
  const centerX = x + size / 2;
  const centerY = y - size / 2;
  const radius = size / 2;
  const c = rgb(0, 0, 0);

  if (filled) {
    page.drawCircle({
      x: centerX,
      y: centerY,
      size: radius,
      color: c,
    });
  } else {
    page.drawCircle({
      x: centerX,
      y: centerY,
      size: radius,
      borderColor: c,
      borderWidth: 1.0,
    });
  }
}
