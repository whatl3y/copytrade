/**
 * Parser for OGE Form 278-T (Periodic Transaction Report) PDFs as published
 * on whitehouse.gov for executive-branch officials.
 *
 * Unlike the House PTR template, OGE 278-T's text layer splits each trade
 * across TWO bands of the page:
 *
 *   Transactions               (top of each page)
 *   # \tYES/NO
 *   <Description>            \t<Type>      \t<Date>
 *
 *   Amount                     (right-hand column, listed in row order)
 *   $X – $Y
 *   $X – $Y
 *   ...
 *
 * pdf-parse flattens both bands into one stream. To recover row → amount
 * pairing we (a) parse the transaction rows from the upper band, (b) parse
 * the amount ranges from the lower "Amount" band, then (c) zip them by
 * positional order.
 *
 * OGE PDFs are imperfect OCR — dates like "1/28/2025" sometimes render as
 * "1/2812025" and ranges as "$500,001 • $1,000,000" with a bullet instead
 * of a hyphen. The parser tolerates both.
 */
import { PDFParse } from 'pdf-parse';
import { parseDisclosureRange } from './amounts';

export type ParsedOwner = 'self' | 'spouse' | 'joint' | 'dependent' | 'trust';

export interface ParsedOgeTrade {
  rowNum: number;
  description: string;
  ticker: string | null;
  transactionType: string;
  transactionDate: Date;
  amountMin: number | null;
  amountMax: number | null;
  rawText: string;
}

export interface ParsedOgePtr {
  filerName: string | null;
  filerTitle: string | null;
  transactions: ParsedOgeTrade[];
}

/**
 * Map OGE transaction type text to our schema's transaction_type enum.
 */
function mapTxnType(raw: string): string {
  const v = raw.toLowerCase().trim();
  if (v.includes('partial')) return 'sell_partial';
  if (v.startsWith('sale') || v.startsWith('sell')) return 'sell';
  if (v.startsWith('purch') || v.startsWith('buy')) return 'buy';
  if (v.startsWith('exchange')) return 'exchange';
  return 'other';
}

/** Recover MM/DD/YYYY from OCR-mangled dates like "1/2812025" (= 1/28/2025). */
function parseFlexibleDate(s: string): Date | null {
  if (!s) return null;
  const clean = s.trim();
  // 1) standard MM/DD/YYYY
  let m = clean.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  // 2) collapsed "1/2812025" → "1/28/2025"
  m = clean.match(/^(\d{1,2})\/(\d{2})(\d{4})$/);
  if (m) return new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  const d = new Date(clean);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** OGE PDFs use both "-" and "•" as range separators between $A and $B. */
const OGE_AMOUNT_RE = /\$[\d,. ]+\s*[-–•·]\s*\$[\d,. ]+|Over\s+\$[\d,. ]+/g;

function normalizeAmountText(s: string): string {
  return s
    .replace(/\s+/g, ' ')
    .replace(/[•·]/g, '-')   // bullet/middot → hyphen
    .replace(/\.\s*\$/, '-$') // "$100.001 $250,000" → "$100,001-$250,000"
    .trim();
}

/**
 * Extract the ticker from a description if one is present. OGE descriptions
 * for stocks usually embed it like "(AAPL)" or "(NYSE:AAPL)". Bonds/munis
 * have no ticker.
 */
const OGE_TICKER_RE = /\(([A-Z][A-Z0-9.\-]{0,7})\)/;
function extractTicker(s: string): string | null {
  if (!s) return null;
  const m = s.match(OGE_TICKER_RE);
  return m ? m[1] : null;
}

/** Strip C0 control chars and normalize line endings. */
function normalize(text: string): string {
  return text
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
    .replace(/\r\n?/g, '\n');
}

export async function extractTextFromPdf(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  const r = await parser.getText();
  return r.text;
}

export function parseOgePtrText(rawText: string): ParsedOgePtr {
  const text = normalize(rawText);

  // Filer info (top of page 1)
  const lastNameMatch = text.match(/Last\s+Name\s+First\s+Name\s+M[lI]\s*\n\s*([A-Za-z'\-]+)\s+([A-Za-z'\-]+)(?:\s+[A-Z])?/);
  let filerName: string | null = null;
  if (lastNameMatch) {
    filerName = `${lastNameMatch[2]} ${lastNameMatch[1]}`.trim();
  } else {
    const altMatch = text.match(/Filer's\s+Name\s*\n\s*([^\n]+)/i);
    if (altMatch) filerName = altMatch[1].trim();
  }

  // Bound the transactions section. Begins at "Transactions" header (the one
  // that's followed by the column-header row "# Description Type Date"), and
  // ends just before "Amount" (the right-hand column band).
  //
  // pdf-parse interleaves the two bands so the "Amount" header may appear
  // immediately after a transaction row. We use a sliding window: take
  // each chunk between "Transactions" and "Amount" as transaction rows,
  // and each chunk between "Amount" and the next "Transactions" (or end)
  // as the amount column.
  const transactions: ParsedOgeTrade[] = [];
  const rows: Array<Omit<ParsedOgeTrade, 'amountMin' | 'amountMax'>> = [];
  const amountChunks: string[] = [];

  let cursor = 0;
  while (cursor < text.length) {
    const txnHdr = text.indexOf('Transactions', cursor);
    if (txnHdr === -1) break;
    const amtHdr = text.indexOf('\nAmount', txnHdr);
    const txnEnd = amtHdr > -1 ? amtHdr : text.length;
    const txnBand = text.slice(txnHdr, txnEnd);
    rows.push(...extractTransactionRows(txnBand));

    if (amtHdr === -1) break;
    const nextTxnHdr = text.indexOf('Transactions', amtHdr);
    const amtEnd = nextTxnHdr > -1 ? nextTxnHdr : text.length;
    amountChunks.push(text.slice(amtHdr, amtEnd));
    cursor = amtEnd;
  }

  // Flatten all amount chunks into one ordered list of ranges
  const amounts: Array<{ min: number; max: number } | null> = [];
  for (const chunk of amountChunks) {
    for (const m of chunk.matchAll(OGE_AMOUNT_RE)) {
      const normalized = normalizeAmountText(m[0]);
      const range = parseDisclosureRange(normalized);
      amounts.push(range);
    }
  }

  // Zip by positional order. The PDF table is 1-indexed by rowNum.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const a = amounts[i] || null;
    transactions.push({
      ...r,
      amountMin: a ? a.min : null,
      amountMax: a ? a.max : null,
    });
  }

  return {
    filerName,
    filerTitle: null,
    transactions,
  };
}

/**
 * Parse one transactions-band slice into per-row records.
 * Tolerant of OCR noise — uses the (Purchase|Sale|Exchange) keyword as the
 * anchor and walks backwards for the description, forwards for the date.
 */
function extractTransactionRows(
  band: string,
): Array<Omit<ParsedOgeTrade, 'amountMin' | 'amountMax'>> {
  const rows: Array<Omit<ParsedOgeTrade, 'amountMin' | 'amountMax'>> = [];
  // Type and date appear on the same line, tab-separated. The description
  // can wrap one or two lines.
  const re =
    /(\d+)\s+(?:YES|NO)[^\n]*\n([\s\S]+?)\t\s*(Purchase|Sale\s*\(partial\)|Sale|Exchange)\s+\t?\s*([\d/]+)/g;
  for (const m of band.matchAll(re)) {
    const rowNum = Number(m[1]);
    const description = m[2]
      .replace(/[\t\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const transactionType = mapTxnType(m[3]);
    const date = parseFlexibleDate(m[4]);
    if (!date) continue;
    if (!description || description.length < 3) continue;
    rows.push({
      rowNum,
      description,
      ticker: extractTicker(description),
      transactionType,
      transactionDate: date,
      rawText: m[0].slice(0, 300),
    });
  }
  return rows;
}

export async function parseOgePtrBuffer(buffer: Buffer): Promise<ParsedOgePtr> {
  const text = await extractTextFromPdf(buffer);
  return parseOgePtrText(text);
}
