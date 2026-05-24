/**
 * Federal Judges ingester via CourtListener.
 *
 * CourtListener (Free Law Project) has already processed every public US
 * federal judicial financial disclosure into a structured REST + bulk API.
 * Reusing it is dramatically cheaper than re-extracting from JEFS PDFs
 * ourselves.
 *
 * API: https://www.courtlistener.com/help/api/rest/v4/financial-disclosures
 * Endpoints used:
 *   /api/rest/v4/financial-disclosures/  — paginated list of disclosure docs
 *   /api/rest/v4/people/{id}/            — judge biographical info
 *
 * Trade rows live in two related endpoints:
 *   /api/rest/v4/investments/   — investment line items
 *   /api/rest/v4/agreements/    — agreements (less interesting)
 *
 * Auth: optional token via COURTLISTENER_TOKEN (anon is rate-limited to 100/h).
 * Latency: trades arrive in CourtListener days–weeks after the legal filing
 * deadline (45 days for judicial PTRs), so we sync once a day.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import {
  log,
  config,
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
  type Filing,
} from '@copytrade/core';
import {
  jdrValueRange,
  classifyJudicialTransaction,
  extractTicker,
} from '../libs/jdrCodes';

const BASE = 'https://www.courtlistener.com';

interface DisclosureRow {
  id: number;
  /** CourtListener returns this as a fully-qualified API URL, not a bare id */
  person: string | number;
  year: number;
  filepath: string | null;
  thumbnail: string | null;
  page_count: number;
  date_created: string;
  date_modified: string;
  is_amended: boolean;
}

function extractPersonId(personField: string | number): number | null {
  if (typeof personField === 'number') return personField;
  const m = String(personField).match(/\/people\/(\d+)\/?$/);
  return m ? Number(m[1]) : null;
}

interface PersonRow {
  id: number;
  name_first: string | null;
  name_middle: string | null;
  name_last: string | null;
  name_suffix: string | null;
  positions: Array<{ court?: { full_name?: string }; position_type?: string }>;
}

interface InvestmentRow {
  id: number;
  description: string | null;
  redacted: boolean;
  transaction_during_reporting_period: string | null;
  transaction_date: string | null;
  transaction_date_raw: string | null;
  transaction_value_code: string | null;
  transaction_gain_code: string | null;
  has_inferred_values: boolean;
  financial_disclosure: string; // URL pointing to the disclosure
  page_number?: number | null;
}

// CourtListener rate limits: 100 req/hour unauthenticated, 5000/hour with a
// token. We throttle our own requests + back off on 429 to stay polite.
// Token: free at https://www.courtlistener.com/help/api/rest/ — strongly
// recommended; without it backfills of >50 disclosures will hit the limit.
const CL_MIN_INTERVAL_MS = (() => {
  // Authenticated: 5000/h ≈ 720ms per req. Anon: 100/h ≈ 36s per req.
  // We aim a bit under each to leave headroom.
  if (config.sources.courtListenerToken) return 800;
  return 38_000;
})();
let lastClCallAt = 0;

async function clFetch<T>(url: string, attempt = 1): Promise<T> {
  const wait = CL_MIN_INTERVAL_MS - (Date.now() - lastClCallAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastClCallAt = Date.now();

  const headers: Record<string, string> = {
    'User-Agent': config.sources.secUserAgent,
    Accept: 'application/json',
  };
  if (config.sources.courtListenerToken) {
    headers.Authorization = `Token ${config.sources.courtListenerToken}`;
  }
  const res = await fetch(url, { headers });

  // 429: rate-limited. Respect the Retry-After header when present; otherwise
  // back off exponentially up to 5 attempts before giving up.
  if (res.status === 429 && attempt <= 5) {
    const retryAfter = Number(res.headers.get('Retry-After')) || 60 * attempt;
    log.warn(
      { url, attempt, retryAfter, hasToken: !!config.sources.courtListenerToken },
      'CourtListener 429 — backing off',
    );
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return clFetch(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`CourtListener GET ${url} failed: ${res.status}`);
  return (await res.json()) as T;
}

interface ListResult<T> {
  /** v4 returns either a number or a count-URL string in `count`; we don't rely on it. */
  count?: number | string;
  next: string | null;
  previous: string | null;
  results: T[];
}

async function fetchAllPages<T>(initialUrl: string, maxPages = 50): Promise<T[]> {
  let url: string | null = initialUrl;
  const all: T[] = [];
  let pages = 0;
  while (url && pages < maxPages) {
    const page: ListResult<T> = await clFetch(url);
    all.push(...page.results);
    url = page.next;
    pages++;
  }
  return all;
}

/**
 * Pull all investment line items for one judicial disclosure and insert them
 * as trade rows.
 *
 * Trades only exist when CourtListener has classified the row as a
 * `transaction_during_reporting_period` — i.e. an actual buy/sell event,
 * not a year-end position summary. Position-only rows are skipped.
 */
async function extractInvestmentsForFiling(filing: Filing, personId: number): Promise<number> {
  const investments = await fetchAllPages<InvestmentRow>(
    `${BASE}/api/rest/v4/investments/?financial_disclosure=${filing.source_filing_id}&page_size=200`,
  );

  let inserted = 0;
  for (const inv of investments) {
    if (!inv.transaction_during_reporting_period && !inv.transaction_date) continue;
    if (inv.redacted) continue;
    if (!inv.description) continue;

    const txnType = classifyJudicialTransaction(inv.transaction_during_reporting_period);
    const range = jdrValueRange(inv.transaction_value_code);
    const ticker = extractTicker(inv.description);
    const transactionDate = inv.transaction_date
      ? new Date(inv.transaction_date)
      : filing.filed_at;
    if (!transactionDate || Number.isNaN(transactionDate.getTime())) continue;

    const trade: NewTrade = {
      person_id: personId,
      filing_id: filing.id,
      source: 'judiciary_disclosure',
      source_trade_id: String(inv.id),
      ticker,
      asset_name: inv.description.slice(0, 500),
      asset_type: ticker ? 'stock' : 'other',
      transaction_type: txnType as any,
      transaction_date: transactionDate,
      disclosure_date: filing.filed_at,
      amount_min: range ? range.min.toFixed(2) : null,
      amount_max: range ? range.max.toFixed(2) : null,
      amount_estimate: null, // computed by insertTradeIfNew
      shares: null,
      price_per_share: null,
      amount_exact: null,
      option_strike: null,
      option_expiry: null,
      option_type: null,
      owner: 'self',
      comment: inv.has_inferred_values ? 'CourtListener inferred values' : null,
      raw_data: inv as any,
    };
    const row = await insertTradeIfNew(trade);
    if (row) inserted++;
  }

  return inserted;
}

export async function fetchAndIngest(maxDisclosures = 100): Promise<{
  filingsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('judiciary_disclosure');
  let filingsSeen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;
  const touchedPersonIds = new Set<number>();

  try {
    // Pull newest disclosures first
    let url: string | null =
      `${BASE}/api/rest/v4/financial-disclosures/?order_by=-date_created&page_size=50`;
    const personCache = new Map<number, PersonRow>();

    while (url && filingsSeen < maxDisclosures) {
      const page: ListResult<DisclosureRow> = await clFetch(url);
      for (const d of page.results) {
        if (filingsSeen >= maxDisclosures) break;
        filingsSeen++;
        const sourceFilingId = String(d.id);
        const existing = await findFilingBySourceId('judiciary_disclosure', sourceFilingId);
        if (existing) continue;

        try {
          const personId = extractPersonId(d.person);
          if (personId == null) {
            log.warn({ disclosureId: d.id, person: d.person }, 'No usable person id');
            continue;
          }
          let judge = personCache.get(personId);
          if (!judge) {
            judge = await clFetch<PersonRow>(`${BASE}/api/rest/v4/people/${personId}/`);
            personCache.set(personId, judge);
          }

          const first = judge.name_first || '';
          const middle = judge.name_middle || '';
          const last = judge.name_last || '';
          const suffix = judge.name_suffix || '';
          const fullName = [first, middle, last, suffix].filter(Boolean).join(' ').trim();
          const currentPos = judge.positions?.[0];
          const courtName = currentPos?.court?.full_name || null;

          const isScotus = (courtName || '').toLowerCase().includes('supreme court');
          const personType = isScotus ? 'supreme_court_justice' : 'federal_judge';

          const personValues: NewPerson = {
            slug: '',
            person_type: personType,
            full_name: fullName,
            first_name: first || null,
            last_name: last || null,
            suffix: suffix || null,
            party: null,
            state: null,
            district: null,
            chamber: null,
            court: courtName,
            cik: null,
            issuer_cik: null,
            issuer_ticker: null,
            issuer_name: null,
            insider_title: null,
            is_director: null,
            is_officer: null,
            is_ten_percent_owner: null,
            title: isScotus ? 'Supreme Court Justice' : 'Federal Judge',
            photo_url: null,
            official_url: `${BASE}/person/${judge.id}/`,
            estimated_pnl_usd: null,
            win_rate: null,
          };
          const person = await upsertPerson(personValues, ['full_name', 'person_type']);

          const filing = await upsertFiling({
            source: 'judiciary_disclosure',
            source_filing_id: sourceFilingId,
            person_id: person.id,
            filed_at: d.date_created ? new Date(d.date_created) : null,
            document_url: d.filepath ? d.filepath : `${BASE}/financial-disclosures/${d.id}/`,
            raw_metadata: d as any,
          });
          filingsNew++;

          // Pull per-investment trade rows for this filing
          const tradeCount = await extractInvestmentsForFiling(filing, person.id);
          tradesInserted += tradeCount;
          if (tradeCount > 0) {
            touchedPersonIds.add(person.id);
          }
          await markFilingProcessed(filing.id, tradeCount);

          log.info(
            { person: fullName, year: d.year, sourceFilingId, trades: tradeCount },
            `Registered judicial disclosure (${tradeCount} trades)`,
          );
        } catch (err: any) {
          log.error(
            { disclosureId: d.id, err: err.message },
            'Failed to register judicial disclosure',
          );
        }
      }
      url = page.next;
    }

    // Refresh denormalized stats for any judge whose trades changed
    for (const id of touchedPersonIds) {
      try {
        await refreshPersonStats(id);
      } catch (err: any) {
        log.error({ id, err: err.message }, 'Failed to refresh judge stats');
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: filingsSeen,
      filings_new: filingsNew,
      trades_inserted: tradesInserted,
    });
    log.info({ filingsSeen, filingsNew, tradesInserted }, 'CourtListener sync complete');
    return { filingsSeen, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

/**
 * Re-process disclosures that we registered earlier but never pulled
 * investments for (e.g. when this code rolled out after some filings already
 * existed). Walks the local filings table and back-fills trades for each.
 */
export async function backfillInvestmentsForExistingDisclosures(
  limit?: number,
): Promise<{ disclosures: number; tradesInserted: number }> {
  const { db } = await import('@copytrade/core');
  let q = db
    .selectFrom('filings')
    .selectAll()
    .where('source', '=', 'judiciary_disclosure')
    .where('trades_extracted_count', '=', 0)
    .where('person_id', 'is not', null)
    .orderBy('filed_at', 'desc');
  if (limit) q = q.limit(limit);
  const pending = await q.execute();
  log.info({ pending: pending.length }, 'Backfilling investments for existing judicial filings');

  let total = 0;
  const touched = new Set<number>();
  for (const filing of pending) {
    if (!filing.person_id) continue;
    try {
      const count = await extractInvestmentsForFiling(filing, filing.person_id);
      total += count;
      if (count > 0) {
        touched.add(filing.person_id);
        log.info(
          { id: filing.id, sourceFilingId: filing.source_filing_id, count },
          'Extracted judicial trades',
        );
      }
      await markFilingProcessed(filing.id, count);
    } catch (err: any) {
      log.error({ id: filing.id, err: err.message }, 'Failed to backfill investments');
    }
  }

  for (const id of touched) {
    try {
      await refreshPersonStats(id);
    } catch (err: any) {
      log.error({ id, err: err.message }, 'Failed to refresh judge stats');
    }
  }

  log.info({ disclosures: pending.length, tradesInserted: total }, 'Backfill complete');
  return { disclosures: pending.length, tradesInserted: total };
}

if (require.main === module) {
  const cmd = process.argv[2];
  const run = cmd === 'backfill'
    ? backfillInvestmentsForExistingDisclosures()
    : fetchAndIngest();
  run
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'CourtListener fetch failed');
      process.exit(1);
    });
}
