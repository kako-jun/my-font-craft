/**
 * テンプレ v4（#142）は完全モノクロ: PDF を毎回ラスタライズして、全画素が無彩色（R==G==B）か検査する。
 * PDF の描画命令の文字列検査ではなく、実際に紙へ出る色で見る（色指定の抜け・画像埋め込みの色も拾う）。
 * ラスタライズに poppler の pdftoppm を使う。無い環境では skip する。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { createCanvas, loadImage } from '../helpers/canvas-polyfill';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import { generateTemplatePDF } from '../../src/lib/template/generator';

const hasPdftoppm = spawnSync('pdftoppm', ['-v']).error === undefined;

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-mono-'));
afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** PDF の先頭 pages ページを 100dpi の PNG にし、無彩色でない画素の数をページごとに返す */
async function chromaticPixelCounts(
  pdf: Uint8Array,
  name: string,
  pages: number,
): Promise<number[]> {
  const pdfPath = path.join(workDir, `${name}.pdf`);
  fs.writeFileSync(pdfPath, pdf);
  const prefix = path.join(workDir, name);
  const r = spawnSync('pdftoppm', [
    '-r',
    '100',
    '-f',
    '1',
    '-l',
    String(pages),
    '-png',
    pdfPath,
    prefix,
  ]);
  expect(r.status, `pdftoppm 失敗: ${r.stderr?.toString()}`).toBe(0);
  const pngs = fs
    .readdirSync(workDir)
    .filter((f) => f.startsWith(`${name}-`) && f.endsWith('.png'))
    .sort();
  expect(pngs.length).toBe(pages);

  const counts: number[] = [];
  for (const png of pngs) {
    const img = await loadImage(path.join(workDir, png));
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, img.width, img.height);
    let chromatic = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] !== data[i + 1] || data[i + 1] !== data[i + 2]) chromatic++;
    }
    counts.push(chromatic);
  }
  return counts;
}

describe.skipIf(!hasPdftoppm)('テンプレ PDF は完全モノクロ (#142)', () => {
  it('検査自体が色を検出できる（陽性対照: 赤い四角を含む PDF）', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([210, 297]);
    page.drawRectangle({ x: 20, y: 20, width: 50, height: 50, color: rgb(1, 0, 0) });
    const counts = await chromaticPixelCounts(await doc.save(), 'control', 1);
    expect(counts[0]).toBeGreaterThan(0);
  });

  it('ひらがな＋英数字・フォント名つきの先頭 2 ページに有彩色の画素が 1 つも無い', async () => {
    const pdf = await generateTemplatePDF({
      fontName: 'テスト手書き',
      includeHiragana: true,
      includeKatakana: false,
      includeKanji: false,
      includeAlphaNum: true,
    });
    const counts = await chromaticPixelCounts(pdf, 'template', 2);
    expect(counts).toEqual([0, 0]);
  }, 120_000);

  it('フォント名なし・カタカナのみでも無彩色', async () => {
    const pdf = await generateTemplatePDF({
      fontName: '',
      includeHiragana: false,
      includeKatakana: true,
      includeKanji: false,
      includeAlphaNum: false,
    });
    const counts = await chromaticPixelCounts(pdf, 'template-kata', 1);
    expect(counts).toEqual([0]);
  }, 120_000);
});
