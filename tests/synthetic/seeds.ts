/**
 * シードの分離（#149）。過剰適合を避けるため、
 * - 直す側が見るシード（DEV_SEEDS）: 既定の `npm run loop` はこれだけを使う。
 * - 合否を決める取り置きシード（HOLDOUT_SEED_NAMES）: 名前だけを決め、数値は名前から決まる。
 *   既定のループでは使わず、`--holdout` のときだけ実行する。直す側は取り置きの出力を見て直さない。
 */

/** 直す側が見るシード（既定） */
export const DEV_SEEDS: number[] = [0x141];

/** 取り置きシードの名前。数値は名前の FNV-1a ハッシュ（名前が同じなら常に同じ値） */
export const HOLDOUT_SEED_NAMES = ['holdout-1', 'holdout-2'] as const;

export function seedFromName(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function holdoutSeeds(): number[] {
  return HOLDOUT_SEED_NAMES.map(seedFromName);
}
