import { describe, expect, it } from 'vitest';
import { buildTemplateTitle, TEMPLATE_WRITE_GUIDE } from '../../src/lib/template/generator';

describe('template PDF header and guide text', () => {
  it('does not show a default-looking font name on first print', () => {
    expect(buildTemplateTitle('')).toBe('MyFontCraft');
    expect(buildTemplateTitle('   ')).toBe('MyFontCraft');
  });

  it('shows a font name only when the user explicitly entered one', () => {
    expect(buildTemplateTitle('My Handwriting')).toBe('MyFontCraft — "My Handwriting"');
    expect(buildTemplateTitle('  My Handwriting  ')).toBe('MyFontCraft — "My Handwriting"');
  });

  it('explains the black frame and the "unused" box in the printed guide line', () => {
    expect(TEMPLATE_WRITE_GUIDE).toContain('黒枠');
    expect(TEMPLATE_WRITE_GUIDE).toContain('使わない');
    // v4 はモノクロ・黒枠のみ。旧テンプレの青い内枠・ガイド線・チェック欄の語は出さない
    expect(TEMPLATE_WRITE_GUIDE).not.toContain('青');
    expect(TEMPLATE_WRITE_GUIDE).not.toContain('チェック');
    expect(TEMPLATE_WRITE_GUIDE).not.toContain('✓');
  });
});
