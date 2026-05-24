/**
 * Ethics in Government Act (EIGA) value codes used on AO-10 / AO-10A
 * judicial financial disclosure forms.
 *
 * Two distinct code spaces:
 *   A–H  → income codes (transaction_gain_code, income_during_reporting_period_code)
 *   J–P  → value codes  (transaction_value_code, gross_value_code)
 *
 * Reference: https://www.uscourts.gov/sites/default/files/uscourts/forms/ao10a.pdf
 */
const VALUE_RANGES: Record<string, { min: number; max: number }> = {
  J: { min: 1, max: 15_000 },
  K: { min: 15_001, max: 50_000 },
  L: { min: 50_001, max: 100_000 },
  M: { min: 100_001, max: 250_000 },
  N: { min: 250_001, max: 500_000 },
  O: { min: 500_001, max: 1_000_000 },
  P1: { min: 1_000_001, max: 5_000_000 },
  P2: { min: 5_000_001, max: 25_000_000 },
  P3: { min: 25_000_001, max: 50_000_000 },
  P4: { min: 50_000_001, max: 50_000_001 }, // "more than $50M" — bound = self
};

const INCOME_RANGES: Record<string, { min: number; max: number }> = {
  A: { min: 1, max: 1_000 },
  B: { min: 1_001, max: 2_500 },
  C: { min: 2_501, max: 5_000 },
  D: { min: 5_001, max: 15_000 },
  E: { min: 15_001, max: 50_000 },
  F: { min: 50_001, max: 100_000 },
  G: { min: 100_001, max: 1_000_000 },
  H1: { min: 1_000_001, max: 5_000_000 },
  H2: { min: 5_000_001, max: 5_000_001 },
};

export function jdrValueRange(code: string | null | undefined): { min: number; max: number } | null {
  if (!code) return null;
  const key = code.trim().toUpperCase();
  return VALUE_RANGES[key] ?? null;
}

export function jdrIncomeRange(code: string | null | undefined): { min: number; max: number } | null {
  if (!code) return null;
  const key = code.trim().toUpperCase();
  return INCOME_RANGES[key] ?? null;
}

/**
 * Map CourtListener's `transaction_during_reporting_period` free-text field
 * to our schema's transaction_type enum.
 */
export function classifyJudicialTransaction(raw: string | null | undefined): string {
  const v = (raw || '').toLowerCase().trim();
  if (!v) return 'other';
  if (v.includes('partial') || v.includes('(part)')) return 'sell_partial';
  if (v.startsWith('sold') || v.startsWith('sale') || v.includes('sell')) return 'sell';
  if (v.startsWith('buy') || v.startsWith('bought') || v.startsWith('purchas')) return 'buy';
  if (v.startsWith('exchange') || v.includes('exchanged')) return 'exchange';
  if (v.includes('distribut')) return 'other';
  if (v.startsWith('gift')) return 'gift';
  return 'other';
}

/**
 * Try to pull a ticker out of an asset description. Judicial disclosures
 * typically write tickers inline like "Apple Inc. (AAPL)" or "(AAPL)".
 */
export function extractTicker(description: string | null | undefined): string | null {
  if (!description) return null;
  const m = description.match(/\(([A-Z][A-Z0-9.\-]{0,7})\)/);
  return m ? m[1] : null;
}
