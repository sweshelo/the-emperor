/**
 * 評価の統計（勝率の信頼区間と、同じ試合条件での対の比較）。
 */

/** 勝率の 95% 信頼区間（Wilson。試合数が少ない・勝率が 0/1 に近い時も幅が崩れない） */
export function wilson(wins: number, n: number, z = 1.96): { rate: number; lo: number; hi: number } {
  if (n <= 0) return { rate: 0, lo: 0, hi: 1 };
  const p = wins / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { rate: p, lo: Math.max(0, c - h), hi: Math.min(1, c + h) };
}

export interface PairedResult {
  /** 両方に結果がある試合条件の数 */
  n: number;
  /** 勝率の差（B − A） */
  diff: number;
  /** 差の 95% 信頼区間 */
  lo: number;
  hi: number;
  /** A だけ勝った / B だけ勝った試合条件の数（結果が分かれたもの） */
  onlyA: number;
  onlyB: number;
  /** 差が 0 という仮説の両側 p 値（McNemar、連続修正つき） */
  p: number;
}

/** 標準正規分布の上側確率（Abramowitz–Stegun 7.1.26 による erfc の近似） */
function normalSf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erfc = y * Math.exp(-x * x);
  return z >= 0 ? erfc / 2 : 1 - erfc / 2;
}

/**
 * 同じ試合条件（デッキ・シード・席）での勝敗の対を比べる。a・b は条件ごとの勝ち（1）負け（0）。
 * 独立に 2 回測るより、条件の運の差が打ち消し合うので誤差がずっと小さい。
 */
export function paired(a: readonly number[], b: readonly number[]): PairedResult {
  const n = Math.min(a.length, b.length);
  let onlyA = 0;
  let onlyB = 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d > 0) onlyB++;
    if (d < 0) onlyA++;
    sum += d;
    sumSq += d * d;
  }
  const diff = n > 0 ? sum / n : 0;
  const variance = n > 1 ? (sumSq - n * diff * diff) / (n - 1) : 0;
  const se = n > 0 ? Math.sqrt(variance / n) : 0;
  const disc = onlyA + onlyB;
  const chi = disc > 0 ? (Math.abs(onlyA - onlyB) - 1) / Math.sqrt(disc) : 0;
  const p = disc > 0 ? Math.min(1, 2 * normalSf(Math.max(0, chi))) : 1;
  return { n, diff, lo: diff - 1.96 * se, hi: diff + 1.96 * se, onlyA, onlyB, p };
}
