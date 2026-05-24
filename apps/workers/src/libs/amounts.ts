/**
 * House and Senate PTRs disclose transaction values as one of a fixed set of
 * ranges. Convert the displayed label to numeric (min, max) bounds.
 */
const RANGES: Array<{ pattern: RegExp; min: number; max: number }> = [
  { pattern: /\$1\s*-\s*\$1,?000\b/i, min: 1, max: 1_000 },
  { pattern: /\$1,?001\s*-\s*\$15,?000\b/i, min: 1_001, max: 15_000 },
  { pattern: /\$15,?001\s*-\s*\$50,?000\b/i, min: 15_001, max: 50_000 },
  { pattern: /\$50,?001\s*-\s*\$100,?000\b/i, min: 50_001, max: 100_000 },
  { pattern: /\$100,?001\s*-\s*\$250,?000\b/i, min: 100_001, max: 250_000 },
  { pattern: /\$250,?001\s*-\s*\$500,?000\b/i, min: 250_001, max: 500_000 },
  { pattern: /\$500,?001\s*-\s*\$1,?000,?000\b/i, min: 500_001, max: 1_000_000 },
  { pattern: /\$1,?000,?001\s*-\s*\$5,?000,?000\b/i, min: 1_000_001, max: 5_000_000 },
  { pattern: /\$5,?000,?001\s*-\s*\$25,?000,?000\b/i, min: 5_000_001, max: 25_000_000 },
  { pattern: /\$25,?000,?001\s*-\s*\$50,?000,?000\b/i, min: 25_000_001, max: 50_000_000 },
  { pattern: /Over\s*\$50,?000,?000\b/i, min: 50_000_001, max: 50_000_000 },
];

export function parseDisclosureRange(s: string): { min: number; max: number } | null {
  if (!s) return null;
  for (const r of RANGES) {
    if (r.pattern.test(s)) return { min: r.min, max: r.max };
  }
  return null;
}

export function classifyTransaction(t: string | null | undefined): string {
  const v = (t || '').toLowerCase().trim();
  if (!v) return 'other';
  if (v.startsWith('p')) return 'buy';        // 'P' / 'Purchase'
  if (v.startsWith('s (partial)') || v.includes('partial')) return 'sell_partial';
  if (v.startsWith('s')) return 'sell';       // 'S' / 'Sale'
  if (v.startsWith('e') || v.includes('exchange')) return 'exchange';
  return 'other';
}
