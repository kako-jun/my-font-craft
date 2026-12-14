/**
 * 合成テストデータの全組合せ実行（#141）。CI には載せない重いコマンド:
 *   npm run test:synthetic-matrix [-- --save-images] [-- --only <ケース名の部分一致>]
 *
 * 段ごとの合否表と「使わない」欄の閾値実測表を Markdown で標準出力に出す。
 * --save-images を付けると tests/fixtures/synthetic-out/ に画像を保存する（.gitignore 対象）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLadder, PHOTO_LIKE, unusedSweepCase, unusedSweepMarks } from './cases';
import { measureCase, verdict, type PageMetrics } from './measure';
import { renderCase, UNUSED_INNER_MARGIN_MM } from './render';
import type { CaseSpec } from './spec';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, '..', 'fixtures', 'synthetic-out');
const args = process.argv.slice(2);
const saveImages = args.includes('--save-images');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : undefined;

async function run(spec: CaseSpec): Promise<{ m: PageMetrics; ext: string }> {
  const rc = await renderCase(spec);
  if (saveImages) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, `${spec.id}.${rc.image.ext}`), rc.image.bytes);
  }
  return { m: await measureCase(rc), ext: rc.image.ext };
}

function pct(v: number): string {
  return (v * 100).toFixed(1) + '%';
}

async function main() {
  console.log('## 段ごとの合否\n');
  console.log(
    '| 段 | ケース | 判定 | 再現率 平均/最小 | 採用 ok/期待 | 空マス誤検出px | 字外の黒px（枠の切れ端） | 理由 |',
  );
  console.log('|---|---|---|---|---|---|---|---|');
  for (const st of buildLadder()) {
    for (const c of st.cases) {
      if (only && !c.id.includes(only)) continue;
      const { m } = await run(c);
      const v = verdict(m);
      console.log(
        `| ${st.stage} | ${c.id} | ${v.pass ? 'PASS' : 'FAIL'} | ${m.accepted ? `${pct(m.recallMean)} / ${pct(m.recallMin)}` : '-'} | ${m.adoptedOk}/${m.adoptedExpected} | ${m.emptyFalsePx} | ${m.strayPx} (${m.frameFragmentPx}) | ${v.reasons.join('、')} |`,
      );
    }
  }

  console.log(
    `\n## 「使わない」欄の閾値実測（濃度しきい値 0.25・面積しきい値 3%・内寄せ ${UNUSED_INNER_MARGIN_MM}mm）\n`,
  );
  const labels = unusedSweepMarks().map((m) => m.label);
  for (const [name, degrade] of [
    ['劣化なし', []],
    ['実写風の劣化（傾き・色むら・彩度低下・JPEG）', PHOTO_LIKE],
  ] as const) {
    const { m } = await run(
      unusedSweepCase([...degrade], `unused-sweep-${degrade.length ? 'photo' : 'clean'}`),
    );
    console.log(`\n### ${name}\n`);
    console.log('| 書き込み | 理想条件の面積比 | 印と読まれるべきか | 実際に読まれたか |');
    console.log('|---|---|---|---|');
    m.unusedChecks
      .sort((a, b) => a.charIdx - b.charIdx)
      .forEach((u) => {
        const flag = u.shouldMark === u.observedMarked ? '' : ' ←不一致';
        console.log(
          `| ${labels[u.charIdx]} | ${pct(u.expectedRatio)} | ${u.shouldMark ? '要' : '不要'} | ${u.observedMarked ? '印' : '空欄'}${flag} |`,
        );
      });
    if (!m.accepted) console.log(`\n受理されず: ${m.rejectReason}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
