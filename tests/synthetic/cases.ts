/**
 * ケース定義（#141）。シードとパラメータだけを持つ。画像はコミットしない。
 *
 * - ladder: 「A×劣化なし → 劣化を1軸ずつ → 筆跡タイプ → インク違い」の段ごとのケース。
 *   どの段で初めて落ちるかが、原因の場所（撮影・補正・切り出し側か、筆跡・インク側か）を示す。
 * - representative: CI（npm test）で回す軽い代表ケース。
 * - unusedSweep: 「使わない」欄の閾値実測用（線の太さ・長さ・濃さを振る）。
 */

import { UNUSED_HEIGHT } from '../../src/lib/template/layout';
import { UNUSED_INNER_MARGIN_MM } from './render';
import {
  DEGRADE_IDS,
  type CaseSpec,
  type DegradeSpec,
  type InkId,
  type SourceId,
  type UnusedMarkSpec,
} from './spec';

/** 欄の判定領域（内寄せ後）の高さ mm。欄の高さいっぱいに引いた縦線の長さ（内寄せを変えたら追従する） */
const UNUSED_REGION_HEIGHT_MM = UNUSED_HEIGHT - UNUSED_INNER_MARGIN_MM * 2;

/** 全ケース共通の基準シード */
export const BASE_SEED = 0x141;

/** 空のマスにする文字インデックス（空セルの誤検出を測る。右マスは常に空） */
const BLANK_CHARS = [5, 20, 33];

export interface LadderStage {
  stage: string;
  cases: CaseSpec[];
}

function mk(
  id: string,
  source: SourceId,
  ink: InkId,
  degrade: DegradeSpec[],
  extra: Partial<CaseSpec> = {},
): CaseSpec {
  return {
    id,
    seed: BASE_SEED,
    pageIdx: 0,
    source,
    ink,
    degrade,
    blankChars: BLANK_CHARS,
    ...extra,
  };
}

/** 実写に近い撮影の合成（傾き＋紙の色むら＋彩度低下＋JPEG）。インク違いの段で使う */
export const PHOTO_LIKE: DegradeSpec[] = [
  { id: 'perspective', severity: 1 },
  { id: 'paper-uneven', severity: 1 },
  { id: 'desaturate', severity: 1 },
  { id: 'jpeg420', severity: 1 },
];

const INK_IDS: InkId[] = [
  'black-pen',
  'blue-ballpoint',
  'fine-pen',
  'pencil-hb',
  'light-pencil',
  'cyan-pen',
];

export function buildLadder(): LadderStage[] {
  const stages: LadderStage[] = [];
  stages.push({
    stage: '1. A 活字×劣化なし',
    cases: [
      mk('A-none-p1', 'print', 'black-pen', []),
      mk('A-none-p2', 'print', 'black-pen', [], { pageIdx: 1 }),
    ],
  });
  stages.push({
    stage: '2. A 活字×劣化を1軸ずつ',
    cases: DEGRADE_IDS.flatMap((id) =>
      ([1, 2] as const).map((severity) =>
        mk(`A-${id}-s${severity}`, 'print', 'black-pen', [{ id, severity }]),
      ),
    ),
  });
  stages.push({
    stage: '3. B 活字のゆらぎ',
    cases: [mk('B-none', 'print-jitter', 'black-pen', [])],
  });
  stages.push({
    stage: '4. C 筆跡タイプ（黒ペン・劣化なし）',
    cases: (['hand', 'brush', 'fine'] as const).map((s) => mk(`C-${s}`, s, 'black-pen', [])),
  });
  stages.push({
    stage: '5. D インク違い（手書き風・劣化なし）',
    cases: INK_IDS.map((ink) => mk(`D-${ink}`, 'hand', ink, [])),
  });
  stages.push({
    stage: '6. D インク違い×実写風の劣化（傾き・色むら・彩度低下・JPEG）',
    cases: INK_IDS.map((ink) => mk(`DX-${ink}`, 'hand', ink, PHOTO_LIKE)),
  });
  // 末尾に追加（#157）。既存の段・ケース ID・順序は変えない。紙の配置（回転・枠いっぱいに写らない）
  stages.push({
    stage: '7. R 紙の配置（面内の回転・紙が枠いっぱいに写らない・木目背景）',
    cases: (['rot10', 'rot20', 'rot30', 'small-paper'] as const).map((id) =>
      mk(`R-${id}`, 'print', 'black-pen', [{ id, severity: 1 }]),
    ),
  });
  return stages;
}

/** CI で回す軽い代表ケース（WASM 実行は 1 枚 5〜6 秒かかるので少数に絞る） */
export function representativeCases(): CaseSpec[] {
  return [
    mk('rep-A-none', 'print', 'black-pen', []),
    mk('rep-hand-photo', 'hand', 'black-pen', PHOTO_LIKE),
    // 「使わない」欄: 幅0.5mmの縦線（確実に印と読まれる）と、濃さ0.2の線（理想条件で面積比0% = 空欄）の対比
    mk('rep-unused', 'print', 'black-pen', [], {
      unused: [
        {
          charIdx: 0,
          cellIdx: 0,
          shape: 'vline',
          widthMm: 0.5,
          lengthMm: UNUSED_REGION_HEIGHT_MM,
          density: 1,
        },
        {
          charIdx: 2,
          cellIdx: 0,
          shape: 'vline',
          widthMm: 0.5,
          lengthMm: UNUSED_REGION_HEIGHT_MM,
          density: 0.2,
        },
      ],
    }),
  ];
}

/** 「使わない」欄の閾値実測。1 ページ内の文字インデックスごとに 1 つの書き込みを割り当てる */
export function unusedSweepMarks(): { label: string; mark: UnusedMarkSpec }[] {
  const out: { label: string; mark: Omit<UnusedMarkSpec, 'charIdx' | 'cellIdx'> }[] = [];
  const full = UNUSED_REGION_HEIGHT_MM;
  for (const w of [0.2, 0.3, 0.4, 0.5, 0.8, 1.0]) {
    out.push({
      label: `縦線 幅${w}mm 長${full}mm 濃1.0`,
      mark: { shape: 'vline', widthMm: w, lengthMm: full, density: 1 },
    });
  }
  for (const d of [0.2, 0.3, 0.5, 0.7]) {
    out.push({
      label: `縦線 幅0.4mm 長${full}mm 濃${d}`,
      mark: { shape: 'vline', widthMm: 0.4, lengthMm: full, density: d },
    });
  }
  for (const len of [0.8, 1.2]) {
    out.push({
      label: `縦線 幅0.5mm 長${len}mm 濃1.0`,
      mark: { shape: 'vline', widthMm: 0.5, lengthMm: len, density: 1 },
    });
  }
  for (const w of [0.1, 0.2, 0.3, 0.5]) {
    out.push({
      label: `横線 幅${w}mm 長13mm 濃1.0`,
      mark: { shape: 'hline', widthMm: w, lengthMm: 13, density: 1 },
    });
  }
  for (const len of [3, 5, 8, 10]) {
    out.push({
      label: `横線 幅0.3mm 長${len}mm 濃1.0`,
      mark: { shape: 'hline', widthMm: 0.3, lengthMm: len, density: 1 },
    });
  }
  for (const d of [0.5, 0.8, 1.0, 1.2]) {
    out.push({
      label: `点 径${d}mm 濃1.0`,
      mark: { shape: 'dot', widthMm: d, lengthMm: 0, density: 1 },
    });
  }
  for (const [w, len] of [
    [0.3, 6],
    [0.3, 10],
    [0.5, 6],
    [0.5, 10],
  ] as const) {
    out.push({
      label: `×印 幅${w}mm 広がり${len}mm 濃1.0`,
      mark: { shape: 'cross', widthMm: w, lengthMm: len, density: 1 },
    });
  }
  for (const d of [0.2, 0.3, 0.5]) {
    out.push({
      label: `×印 幅0.5mm 広がり10mm 濃${d}`,
      mark: { shape: 'cross', widthMm: 0.5, lengthMm: 10, density: d },
    });
  }
  return out.map((o, i) => ({ label: o.label, mark: { ...o.mark, charIdx: i, cellIdx: 0 } }));
}

export function unusedSweepCase(degrade: DegradeSpec[], id: string): CaseSpec {
  return {
    id,
    seed: BASE_SEED,
    pageIdx: 0,
    source: 'print',
    ink: 'black-pen',
    degrade,
    unused: unusedSweepMarks().map((m) => m.mark),
  };
}
