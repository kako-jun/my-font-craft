/**
 * 合成テストデータ生成器の仕様（#141）
 *
 * v4 テンプレを描画し、その上に「字の出どころ（軸1）」と「劣化（軸2）」を掛け合わせた
 * 画像を決定論的に作る。画像はコミットしない。ここに書くのはシードとケース定義だけ。
 *
 * 軸1 字の出どころ
 *   A 活字（基準線）／B 活字のゆらぎ／C 筆跡タイプ（手書き風・筆ペン風・細字風）／D インク違い
 * 軸2 劣化
 *   なし／透視／傾き＋影／カール／ぼけ／JPEG 4:2:0／彩度低下／紙の色むら／木目背景／
 *   モノクロ印刷／スキャナ風
 */

// ---------------------------------------------------------------------------
// 軸1: 字の出どころ
// ---------------------------------------------------------------------------

export type SourceId = 'print' | 'print-jitter' | 'hand' | 'brush' | 'fine';

export interface SourceStyle {
  id: SourceId;
  label: string;
  /** 回転ゆらぎ（度, ±）*/
  rotateDeg: number;
  /** せん断ゆらぎ（tan, ±）*/
  skew: number;
  /** 位置ゆらぎ（mm, ±）*/
  offsetMm: number;
  /** 拡縮ゆらぎ（±、1 からの差）*/
  scaleJitter: number;
  /** 字の大きさ（GLYPH_BOX に対する比。既定の活字は 0.75）*/
  size: number;
  /** 太さ操作。0 = そのまま、負 = 細く、正 = 太く（ぼかし後のしきい値をずらす）*/
  weight: number;
  /** 太さのマスごとのゆらぎ（±）。活字の基準線は 0 */
  weightJitter: number;
  /** 線のうねり（mm）。手書きの線の揺れ */
  wobbleMm: number;
  /** 筆圧ムラ（0..1。0 = 一定）*/
  pressure: number;
}

export const SOURCES: Record<SourceId, SourceStyle> = {
  print: {
    id: 'print',
    label: 'A 活字（基準線）',
    rotateDeg: 0,
    skew: 0,
    offsetMm: 0,
    scaleJitter: 0,
    size: 0.75,
    weight: 0,
    weightJitter: 0,
    wobbleMm: 0,
    pressure: 0,
  },
  'print-jitter': {
    id: 'print-jitter',
    label: 'B 活字＋太さ・傾き・位置のゆらぎ',
    rotateDeg: 3,
    skew: 0.06,
    offsetMm: 0.8,
    scaleJitter: 0.06,
    size: 0.75,
    weight: 0.15,
    weightJitter: 0.08,
    wobbleMm: 0,
    pressure: 0,
  },
  hand: {
    id: 'hand',
    label: 'C 手書き風',
    rotateDeg: 4,
    skew: 0.1,
    offsetMm: 1.0,
    scaleJitter: 0.08,
    size: 0.72,
    weight: 0.1,
    weightJitter: 0.08,
    wobbleMm: 0.3,
    pressure: 0.25,
  },
  brush: {
    id: 'brush',
    label: 'C 筆ペン風',
    rotateDeg: 4,
    skew: 0.12,
    offsetMm: 1.0,
    scaleJitter: 0.08,
    size: 0.72,
    weight: 0.45,
    weightJitter: 0.08,
    wobbleMm: 0.4,
    pressure: 0.5,
  },
  fine: {
    id: 'fine',
    label: 'C 細字風',
    rotateDeg: 4,
    skew: 0.1,
    offsetMm: 1.0,
    scaleJitter: 0.08,
    size: 0.72,
    weight: -0.4,
    weightJitter: 0.08,
    wobbleMm: 0.25,
    pressure: 0.2,
  },
};

// ---------------------------------------------------------------------------
// 軸1-D: インク違い
// ---------------------------------------------------------------------------

export type InkId =
  | 'black-pen'
  | 'blue-ballpoint'
  | 'fine-pen'
  | 'pencil-hb'
  | 'light-pencil'
  | 'cyan-pen';

export interface InkSpec {
  id: InkId;
  label: string;
  /** インクの色（紙の白に乗せる色）*/
  rgb: [number, number, number];
  /** 最大の濃さ（0..1。紙の白にどれだけインクの色が乗るか）*/
  opacity: number;
  /** 線の太さ補正（SourceStyle.weight に足す）*/
  weightDelta: number;
  /** 濃さのムラ（0..1。鉛筆の粒状感）*/
  grain: number;
}

export const INKS: Record<InkId, InkSpec> = {
  'black-pen': {
    id: 'black-pen',
    label: '黒ペン',
    rgb: [10, 10, 12],
    opacity: 1,
    weightDelta: 0,
    grain: 0,
  },
  'blue-ballpoint': {
    id: 'blue-ballpoint',
    label: '青ボールペン',
    rgb: [25, 55, 160],
    opacity: 0.95,
    weightDelta: -0.1,
    grain: 0.1,
  },
  'fine-pen': {
    id: 'fine-pen',
    label: '細ペン',
    rgb: [30, 30, 34],
    opacity: 0.95,
    weightDelta: -0.45,
    grain: 0,
  },
  'pencil-hb': {
    id: 'pencil-hb',
    label: '鉛筆HB',
    rgb: [95, 95, 100],
    opacity: 0.85,
    weightDelta: 0.05,
    grain: 0.25,
  },
  'light-pencil': {
    id: 'light-pencil',
    label: '薄い鉛筆',
    rgb: [150, 150, 155],
    opacity: 0.7,
    weightDelta: 0,
    grain: 0.35,
  },
  'cyan-pen': {
    id: 'cyan-pen',
    label: '水色ペン',
    rgb: [110, 195, 235],
    opacity: 0.9,
    weightDelta: -0.1,
    grain: 0.05,
  },
};

// ---------------------------------------------------------------------------
// 軸2: 劣化
// ---------------------------------------------------------------------------

export type DegradeId =
  | 'perspective'
  | 'tilt-shadow'
  | 'curl'
  | 'blur'
  | 'jpeg420'
  | 'desaturate'
  | 'paper-uneven'
  | 'wood'
  | 'mono-print'
  | 'scanner'
  | 'dust'
  // 紙の配置（#157）。ラダーの段 2 には入れない（DEGRADE_IDS 外）。段 7 の追加ケースだけが使う
  | 'rot10'
  | 'rot20'
  | 'rot30'
  | 'small-paper';

export const DEGRADE_IDS: DegradeId[] = [
  'perspective',
  'tilt-shadow',
  'curl',
  'blur',
  'jpeg420',
  'desaturate',
  'paper-uneven',
  'wood',
  'mono-print',
  'scanner',
  'dust',
];

export const DEGRADE_LABELS: Record<DegradeId, string> = {
  perspective: '軽い傾き（透視）',
  'tilt-shadow': '傾き＋影',
  curl: 'カール',
  blur: 'ぼけ',
  jpeg420: 'JPEG 4:2:0',
  desaturate: '彩度低下',
  'paper-uneven': '紙の色むら',
  wood: '木目背景',
  'mono-print': 'モノクロ印刷',
  scanner: 'スキャナ風（歪みなし）',
  dust: 'ほこり（小さな黒点を散らす）',
  rot10: '紙を面内で 10° 回す（木目背景・縮小）',
  rot20: '紙を面内で 20° 回す（木目背景・縮小）',
  rot30: '紙を面内で 30° 回す（木目背景・縮小）',
  'small-paper': '紙が枠いっぱいに写らない（枠の約 80%・軽い回転・木目背景）',
};

/**
 * 劣化の強さ。1 = 実写の測定値の範囲に収まる程度、2 = それを超える強さ（合成は実写より甘いので
 * 実写の範囲を覆うところまで広げる）。
 */
export type Severity = 1 | 2;

export interface DegradeSpec {
  id: DegradeId;
  severity: Severity;
}

// ---------------------------------------------------------------------------
// 「使わない」欄の書き込み
// ---------------------------------------------------------------------------

export interface UnusedMarkSpec {
  /** 1 ページ内の文字インデックス */
  charIdx: number;
  /** 0 = 字を書くマスの欄、1 = 空欄のマスの欄 */
  cellIdx: 0 | 1;
  shape: 'vline' | 'hline' | 'dot' | 'cross';
  /** 線の太さ（mm）。dot は直径 */
  widthMm: number;
  /** 線の長さ（mm）。cross は斜線の水平方向の広がり。dot は無視 */
  lengthMm: number;
  /** 紙の白に対する濃さ（0..1。インクの色は黒、opacity で濃さを決める）*/
  density: number;
  /** 欄の左端からの位置（mm、欄の内寄せ前の座標）。省略 = 中央 */
  xMm?: number;
}

// ---------------------------------------------------------------------------
// ケース
// ---------------------------------------------------------------------------

export interface CaseSpec {
  /** ケース名（出力ファイル名・表の行名に使う）*/
  id: string;
  /** 乱数シード。同じシード＋同じ spec → 同じ画像 */
  seed: number;
  /** 0 始まりのページ番号 */
  pageIdx: number;
  source: SourceId;
  ink: InkId;
  degrade: DegradeSpec[];
  /** 「使わない」欄の書き込み（省略 = 書き込みなし）*/
  unused?: UnusedMarkSpec[];
  /**
   * 字を書かないマス（空セルの誤検出を測る）。ページ内の文字インデックス。
   * 空のマスには何も描かない。
   */
  blankChars?: number[];
}
