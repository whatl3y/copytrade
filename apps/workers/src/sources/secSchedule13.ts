/**
 * SEC Schedules 13D / 13G ingester (institutional / activist position events).
 *
 * 13D = beneficial ownership >5% with intent to influence (activist).
 * 13G = beneficial ownership >5% passive.
 * 13D/A, 13G/A = amendments (filed when stake changes materially).
 *
 * Deadlines (post Feb 2024 rule changes):
 *   13D initial:      5 business days
 *   13D amendment:    2 business days
 *   13G initial:      5 business days (active) or 45 days post-quarter (QII)
 *
 * Source: EDGAR full-text search API
 *   https://efts.sec.gov/LATEST/search-index?forms=SC+13D
 *
 * The search hits already contain the filer CIK, issuer name, issuer ticker,
 * issuer CIK, and accession number — enough to register a `people` record
 * (the filer = beneficial owner, person_type = institutional_manager) and
 * a `trades` row representing the position event. Pulling the underlying
 * XML/HTML document for exact share counts is left to a follow-on extractor.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import {
  log,
  upsertPerson,
  upsertFiling,
  findFilingBySourceId,
  insertTradeIfNew,
  markFilingProcessed,
  refreshPersonStats,
  startSyncRun,
  completeSyncRun,
  failSyncRun,
  type NewPerson,
  type NewTrade,
  type FilingSource,
} from '@copytrade/core';
import { secFetch } from '../libs/http';

const SEARCH_URL = 'https://efts.sec.gov/LATEST/search-index';

interface SearchHit {
  _id: string; // "accession:primary-doc.htm"
  _source: {
    display_names: string[]; // [issuerLabel, filerLabel]
    form: string;            // "SC 13D" | "SC 13D/A" | "SC 13G" | "SC 13G/A"
    file_date: string;       // ISO
    adsh: string;            // accession number
    ciks: string[];          // CIKs in same order as display_names
    file_type?: string;
    items?: string;
  };
}

interface SearchResponse {
  hits: {
    total: { value: number };
    hits: SearchHit[];
  };
}

/**
 * Parse an EDGAR display_names entry of the form:
 *    "Issuer Name  (TICKER)  (CIK 0001234567)"   — when the issuer is public
 *    "Issuer Name  (CIK 0001234567)"             — when no ticker
 *    "FILER NAME  (CIK 0001234567)"
 */
function parseDisplayName(s: string): { name: string; ticker: string | null; cik: string | null } {
  const cikMatch = s.match(/\(CIK\s+(\d+)\)/);
  const cik = cikMatch ? cikMatch[1].padStart(10, '0') : null;
  const tickerMatch = s.match(/\(([A-Z][A-Z0-9.\-]{0,7})\)/);
  // Avoid matching "(CIK ...)" as a ticker
  const ticker = tickerMatch && !tickerMatch[0].startsWith('(CIK') ? tickerMatch[1] : null;
  const name = s
    .replace(/\(CIK\s+\d+\)/g, '')
    .replace(/\([A-Z][A-Z0-9.\-]{0,7}\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { name, ticker, cik };
}

function mapFormToSource(form: string): { source: FilingSource; isAmendment: boolean } {
  const upper = form.toUpperCase();
  if (upper.startsWith('SC 13D')) return { source: 'sec_13d', isAmendment: upper.includes('/A') };
  return { source: 'sec_13g', isAmendment: upper.includes('/A') };
}

/**
 * Classify a 13D/G filing as a 'buy' / 'sell' / 'other' event. Without the
 * underlying document we can't measure the stake change, so:
 *   - Initial filing → 'buy' (crossing 5% means accumulation)
 *   - Amendment      → 'other' (could be increase, decrease, or material change)
 *
 * This is an approximation. A future extractor that diffs successive XMLs
 * for the same (filer, issuer) pair can refine this to 'buy' / 'sell' /
 * 'sell_partial' based on aggregate-amount delta.
 */
function classifyEvent(isAmendment: boolean): string {
  return isAmendment ? 'other' : 'buy';
}

async function searchPage(
  form: 'SC 13D' | 'SC 13G',
  from: number,
  size: number,
  startDate?: string,
  endDate?: string,
): Promise<SearchResponse> {
  const params = new URLSearchParams();
  params.set('q', '');
  params.set('forms', form);
  params.set('from', String(from));
  if (startDate) {
    params.set('dateRange', 'custom');
    params.set('startdt', startDate);
    if (endDate) params.set('enddt', endDate);
  }
  const res = await secFetch(`${SEARCH_URL}?${params.toString()}`);
  if (!res.ok) throw new Error(`EDGAR full-text search ${form} failed: ${res.status}`);
  return (await res.json()) as SearchResponse;
}

async function ingestForm(
  form: 'SC 13D' | 'SC 13G',
  limit: number,
  daysBack: number,
): Promise<{ seen: number; filingsNew: number; tradesInserted: number; touched: Set<number> }> {
  const touched = new Set<number>();
  let seen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;

  // EDGAR caps a single full-text search at 10,000 results; page in 100s.
  const pageSize = 100;
  // daysBack <= 0 means "no date filter — give me the most recent N filings
  // EDGAR has, regardless of date". Useful for initial backfill.
  const useDateFilter = daysBack > 0;
  const today = new Date();
  const start = new Date(today.getTime() - daysBack * 86_400_000);
  const startStr = useDateFilter ? start.toISOString().slice(0, 10) : undefined;
  const endStr = useDateFilter ? today.toISOString().slice(0, 10) : undefined;

  for (let from = 0; from < limit; from += pageSize) {
    const want = Math.min(pageSize, limit - from);
    let resp: SearchResponse;
    try {
      resp = await searchPage(form, from, want, startStr, endStr);
    } catch (err: any) {
      log.error({ form, from, err: err.message }, 'EDGAR search page failed');
      break;
    }
    const hits = resp.hits.hits;
    if (!hits.length) break;
    seen += hits.length;

    for (const hit of hits) {
      const accession = hit._source.adsh || hit._id.split(':')[0];
      const formStr = hit._source.form;
      const { source, isAmendment } = mapFormToSource(formStr);

      const existing = await findFilingBySourceId(source, accession);
      if (existing?.processed_at) continue;

      try {
        const names = hit._source.display_names ?? [];
        const ciks = hit._source.ciks ?? [];
        if (names.length < 2) continue;
        const issuer = parseDisplayName(names[0]);
        const filer = parseDisplayName(names[1]);
        const filerCik = filer.cik ?? (ciks[1] ? ciks[1].padStart(10, '0') : null);
        const issuerCik = issuer.cik ?? (ciks[0] ? ciks[0].padStart(10, '0') : null);
        if (!filerCik || !issuer.name) continue;

        const personValues: NewPerson = {
          slug: '',
          person_type: 'institutional_manager',
          full_name: filer.name,
          first_name: null,
          last_name: null,
          suffix: null,
          party: null,
          state: null,
          district: null,
          chamber: null,
          court: null,
          cik: filerCik,
          issuer_cik: null,
          issuer_ticker: null,
          issuer_name: null,
          insider_title: null,
          is_director: null,
          is_officer: null,
          is_ten_percent_owner: null,
          title: '5%+ Beneficial Owner',
          photo_url: null,
          official_url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${filerCik}&type=SC+13`,
          estimated_pnl_usd: null,
          win_rate: null,
        };
        const person = await upsertPerson(personValues, ['cik']);

        const filing = await upsertFiling({
          source,
          source_filing_id: accession,
          person_id: person.id,
          filed_at: hit._source.file_date ? new Date(hit._source.file_date) : null,
          document_url: `https://www.sec.gov/Archives/edgar/data/${Number(filerCik)}/${accession.replace(/-/g, '')}/${hit._id.split(':')[1] ?? ''}`,
          raw_metadata: hit as any,
        });
        if (!existing) filingsNew++;

        const trade: NewTrade = {
          person_id: person.id,
          filing_id: filing.id,
          source,
          source_trade_id: accession,
          ticker: issuer.ticker,
          asset_name: issuer.name,
          asset_type: 'stock',
          transaction_type: classifyEvent(isAmendment) as any,
          transaction_date: hit._source.file_date ? new Date(hit._source.file_date) : new Date(),
          disclosure_date: hit._source.file_date ? new Date(hit._source.file_date) : null,
          amount_min: null,
          amount_max: null,
          amount_estimate: null,
          shares: null,
          price_per_share: null,
          amount_exact: null,
          option_strike: null,
          option_expiry: null,
          option_type: null,
          owner: 'self',
          comment: isAmendment ? `${formStr} amendment` : `${formStr} initial`,
          raw_data: hit as any,
        };
        const inserted = await insertTradeIfNew(trade);
        if (inserted) {
          tradesInserted++;
          touched.add(person.id);
        }
        await markFilingProcessed(filing.id, inserted ? 1 : 0);
      } catch (err: any) {
        log.error(
          { accession, form: formStr, err: err.message },
          'Failed to process 13D/G filing',
        );
      }
    }

    if (hits.length < want) break;
  }

  return { seen, filingsNew, tradesInserted, touched };
}

export async function fetchAndIngest(limit = 500, daysBack = 30): Promise<{
  filingsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('sec_13d');
  let filingsSeen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;
  const touched = new Set<number>();

  try {
    for (const form of ['SC 13D', 'SC 13G'] as const) {
      log.info({ form, limit, daysBack }, 'Fetching SEC schedule 13 filings');
      const result = await ingestForm(form, limit, daysBack);
      filingsSeen += result.seen;
      filingsNew += result.filingsNew;
      tradesInserted += result.tradesInserted;
      result.touched.forEach((id) => touched.add(id));
    }

    for (const id of touched) {
      try {
        await refreshPersonStats(id);
      } catch (err: any) {
        log.error({ id, err: err.message }, 'Failed to refresh person stats');
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: filingsSeen,
      filings_new: filingsNew,
      trades_inserted: tradesInserted,
    });
    log.info({ filingsSeen, filingsNew, tradesInserted }, 'SEC 13D/G sync complete');
    return { filingsSeen, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  const limit = process.argv[2] ? Number(process.argv[2]) : 500;
  const days = process.argv[3] ? Number(process.argv[3]) : 30;
  fetchAndIngest(limit, days)
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'SEC 13D/G fetch failed');
      process.exit(1);
    });
}
