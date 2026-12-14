/**
 * 「使わない」印で除外した字のレビュー・復元 e2e（#142）
 *
 * - some: 各ページ先頭 3 文字の字ありマスの「使わない」欄に印 → 除外一覧に出て、フォントには入らない。
 *   一覧の「戻す」で戻すと、その字だけフォントに入る。字なしの右マスの欄にだけ印がある字は
 *   除外されず、通常どおり採用される。
 * - all: 全字の欄に印 → 採用 0 字。「フォントを生成できません」になり、一覧から戻した字だけでフォントができる。
 */

import { test, expect, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HIRAGANA, CHARS_PER_PAGE } from '../../src/data/characters';
import { UNUSED_EXCLUDED_CHARS_PER_PAGE } from '../fixtures/generate-mock-scans';
import {
  createZipFromFiles,
  withStageLogs,
  loadFont,
  expectGlyphsForChars,
} from './font-flow-utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES = path.join(__dirname, '..', 'fixtures');

/** 各ページ先頭の除外される字（ページ構成から計算） */
function expectedExcludedChars(): string[] {
  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const out: string[] = [];
  for (let p = 0; p < totalPages; p++) {
    const start = p * CHARS_PER_PAGE;
    out.push(
      ...HIRAGANA.slice(start, start + CHARS_PER_PAGE).slice(0, UNUSED_EXCLUDED_CHARS_PER_PAGE),
    );
  }
  return out;
}

/** 字なしの右マスの欄にだけ印がある字（除外されず採用されるべき字） */
function expectedRightOnlyMarkChars(): string[] {
  const totalPages = Math.ceil(HIRAGANA.length / CHARS_PER_PAGE);
  const out: string[] = [];
  for (let p = 0; p < totalPages; p++) {
    const c = HIRAGANA[p * CHARS_PER_PAGE + UNUSED_EXCLUDED_CHARS_PER_PAGE];
    if (c) out.push(c);
  }
  return out;
}

async function zipFixture(
  dirName: string,
  zipName: string,
): Promise<{ zipPath: string; n: number }> {
  const dir = path.join(FIXTURES, dirName);
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.png'))
    .sort()
    .map((f) => path.join(dir, f));
  expect(files.length).toBeGreaterThanOrEqual(2);
  const zipPath = path.join(FIXTURES, zipName);
  await createZipFromFiles(files, zipPath);
  return { zipPath, n: files.length };
}

async function uploadAndWaitReview(page: Page, zipPath: string) {
  await page.goto('/upload');
  await expect(page.locator('h1')).toContainText('フォントを作成する');
  await page.locator('#zip-input').setInputFiles(zipPath);
  await expect(page.locator('button', { hasText: /フォントを生成|このまま生成/ })).toBeVisible({
    timeout: 180_000,
  });
}

async function buildAndLoadFont(page: Page) {
  await page.click('button:has-text("フォントを生成"), button:has-text("このまま生成")');
  await expect(page.locator('text=フォントが完成しました')).toBeVisible({ timeout: 90_000 });
  const downloadPromise = page.waitForEvent('download');
  await page.click('text=フォントをダウンロード');
  const download = await downloadPromise;
  const fontPath = await download.path();
  expect(fontPath).toBeTruthy();
  return loadFont(fontPath!);
}

test.describe('「使わない」印の除外一覧と復元 (#142)', () => {
  test('印のある字は一覧に出てフォントに入らず、戻すとその字だけ入る', async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const { zipPath } = await zipFixture('mock-scans-unused-some', 'test-upload-unused-some.zip');
    const excluded = expectedExcludedChars();
    const rightOnly = expectedRightOnlyMarkChars();

    try {
      await withStageLogs(page, testInfo, async (logs) => {
        await uploadAndWaitReview(page, zipPath);

        // 除外一覧: 見出しと、除外された字だけの行（右マスだけに印のある字は載らない）
        await expect(page.locator('h2', { hasText: '「使わない」印で除外した字' })).toBeVisible();
        const items = page.locator('.unused-list__item');
        await expect(items).toHaveCount(excluded.length);
        // 通常の読み込み: 除外字は採用 0 の字なので、「置き換わります」の文は出ない
        await expect(page.locator('.unused-note')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText('置き換わります。');
        const listed = await page
          .locator('.unused-list__thumb')
          .evaluateAll((els) => els.map((e) => (e as HTMLImageElement).alt));
        expect([...listed].sort()).toEqual([...excluded].sort());
        for (const c of rightOnly) expect(listed).not.toContain(c);

        // 段階ログ: 各ページで除外セルが数えられている
        expect(
          logs.some((l) =>
            new RegExp(`\\[scan:cells\\] page=1 .*unused=${UNUSED_EXCLUDED_CHARS_PER_PAGE}`).test(
              l.text,
            ),
          ),
          '[scan:cells] に unused= が出ていない',
        ).toBe(true);

        // 先頭の字を戻す → 一覧から消え、メッセージが出る
        const restored = excluded[0];
        await items
          .filter({ has: page.locator(`img[alt="${restored}"]`) })
          .locator('button', { hasText: '戻す' })
          .click();
        await expect(items).toHaveCount(excluded.length - 1);
        await expect(
          page.locator('.message', { hasText: `「${restored}」を戻しました` }),
        ).toBeVisible();

        // フォント生成: 戻した字と通常の字は入る。まだ除外中の字は入らない
        const font = await buildAndLoadFont(page);
        const stillExcluded = excluded.slice(1);
        const expectedInFont = HIRAGANA.filter((c) => !stillExcluded.includes(c));
        expectGlyphsForChars(font, expectedInFont);
        expect(expectedInFont).toContain(restored);
        for (const c of rightOnly) expect(expectedInFont).toContain(c);
        for (const c of stillExcluded) {
          expect(font.charToGlyph(c).index, `除外中の「${c}」がフォントに入っている`).toBe(0);
        }
      });
    } finally {
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    }
  });

  test('全字に印がある（採用0字）→ 生成できない表示、一覧から戻した字だけでフォントができる', async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const { zipPath } = await zipFixture('mock-scans-unused-all', 'test-upload-unused-all.zip');

    try {
      await withStageLogs(page, testInfo, async () => {
        await uploadAndWaitReview(page, zipPath);

        // 採用 0 字: 完了メッセージが 0/83、出口ボタンは「生成できません」で無効
        await expect(
          page.locator('.message', { hasText: `スキャン完了 0/${HIRAGANA.length} 字` }),
        ).toBeVisible();
        const exitButton = page.locator('button', { hasText: 'フォントを生成できません' });
        await expect(exitButton).toBeVisible();
        await expect(exitButton).toBeDisabled();

        // 全字が除外一覧に並ぶ
        const items = page.locator('.unused-list__item');
        await expect(items).toHaveCount(HIRAGANA.length);

        // 1 字だけ戻す → 出口が有効になる
        const restored = 'い';
        await items
          .filter({ has: page.locator(`img[alt="${restored}"]`) })
          .first()
          .locator('button', { hasText: '戻す' })
          .click();
        await expect(items).toHaveCount(HIRAGANA.length - 1);
        await expect(page.locator('button', { hasText: /生成する/ })).toBeEnabled();

        const font = await buildAndLoadFont(page);
        expectGlyphsForChars(font, [restored]);
        for (const c of HIRAGANA.filter((x) => x !== restored)) {
          expect(font.charToGlyph(c).index, `「${c}」がフォントに入っている`).toBe(0);
        }
      });
    } finally {
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    }
  });

  test('既存フォントを読み込んである（merge）と、置き換わる字があるので説明の第2文が出る', async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const { zipPath } = await zipFixture('mock-scans-unused-some', 'test-upload-unused-merge.zip');
    const fontPath = path.join(FIXTURES, 'fonts', 'NotoSansJP-MockScan.otf');

    try {
      await withStageLogs(page, testInfo, async () => {
        await page.goto('/upload');
        await expect(page.locator('h1')).toContainText('フォントを作成する');
        await page.locator('#font-input').setInputFiles(fontPath);
        await expect(page.locator('.message', { hasText: 'インポート完了' })).toBeVisible({
          timeout: 60_000,
        });
        await page.locator('#zip-input').setInputFiles(zipPath);
        await expect(page.locator('.unused-list__item').first()).toBeVisible({ timeout: 180_000 });

        const note = page.locator('.unused-note');
        await expect(note).toHaveCount(1);
        await expect(note).toHaveText('すでにフォントにある字は、戻すとこの字に置き換わります。');
        await page.screenshot({
          path: path.join('/tmp/claude-1001/s/509663414693/scratchpad', 'merge-note.png'),
        });
      });
    } finally {
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    }
  });
});
