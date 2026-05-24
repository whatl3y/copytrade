/**
 * SCOTUS justices sync via CourtListener.
 *
 * Step 1: Look up all current SCOTUS justices using the positions endpoint
 *         filtered to court=scotus and position_type in (jus, ass-jus, c-jus).
 * Step 2: For each justice, upsert as person_type='supreme_court_justice'
 *         (or reclassify if already in our DB as 'federal_judge').
 * Step 3: Pull their financial disclosures + per-investment trades via
 *         CourtListener — same path as courtListener.ts but scoped to one
 *         person at a time.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import {
  log,
  config,
  db,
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
const SCOTUS_POSITION_TYPES = ['jus', 'ass-jus', 'c-jus'];

// Same rate-limit strategy as courtListener.ts
const CL_MIN_INTERVAL_MS = config.sources.courtListenerToken ? 800 : 38_000;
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
  if (res.status === 429 && attempt <= 5) {
    const retryAfter = Number(res.headers.get('Retry-After')) || 60 * attempt;
    log.warn({ url, attempt, retryAfter }, 'CourtListener 429 — backing off');
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return clFetch(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`CourtListener GET ${url} failed: ${res.status}`);
  return (await res.json()) as T;
}

interface ListResult<T> {
  next: string | null;
  results: T[];
}

async function clFetchAll<T>(url: string, max = 50): Promise<T[]> {
  let next: string | null = url;
  const all: T[] = [];
  let pages = 0;
  while (next && pages < max) {
    const page: ListResult<T> = await clFetch(next);
    all.push(...page.results);
    next = page.next;
    pages++;
  }
  return all;
}

interface PositionRow {
  person: any; // can be a URL string or nested object depending on serializer
  position_type: string;
  date_start: string | null;
  date_termination: string | null;
}

interface CLPerson {
  id: number;
  name_first: string | null;
  name_middle: string | null;
  name_last: string | null;
  name_suffix: string | null;
}

interface DisclosureRow {
  id: number;
  person: string | number;
  year: number;
  filepath: string | null;
  date_created: string;
}

interface InvestmentRow {
  id: number;
  description: string | null;
  redacted: boolean;
  transaction_during_reporting_period: string | null;
  transaction_date: string | null;
  transaction_value_code: string | null;
  has_inferred_values: boolean;
}

function extractPersonId(personField: any): number | null {
  if (typeof personField === 'number') return personField;
  if (typeof personField === 'object' && personField?.id) return personField.id;
  if (typeof personField === 'string') {
    const m = personField.match(/\/people\/(\d+)\/?$/);
    return m ? Number(m[1]) : null;
  }
  return null;
}

async function listActiveScotusJustices(): Promise<CLPerson[]> {
  const people = new Map<number, CLPerson>();
  for (const ptype of SCOTUS_POSITION_TYPES) {
    const positions = await clFetchAll<PositionRow>(
      `${BASE}/api/rest/v4/positions/?court=scotus&position_type=${ptype}&page_size=50`,
    );
    for (const pos of positions) {
      // Only active (current) justices — date_termination is null.
      if (pos.date_termination) continue;
      const pid = extractPersonId(pos.person);
      if (!pid || people.has(pid)) continue;
      const person = await clFetch<CLPerson>(`${BASE}/api/rest/v4/people/${pid}/`);
      people.set(pid, person);
    }
  }
  return Array.from(people.values());
}

async function syncJusticeDisclosures(
  cl: CLPerson,
  personDbId: number,
): Promise<{ filingsNew: number; tradesInserted: number }> {
  let filingsNew = 0;
  let tradesInserted = 0;

  // Fetch all disclosures for this CourtListener person
  const disclosures = await clFetchAll<DisclosureRow>(
    `${BASE}/api/rest/v4/financial-disclosures/?person=${cl.id}&page_size=50`,
  );
  log.info({ judge: `${cl.name_first} ${cl.name_last}`, disclosures: disclosures.length });

  for (const d of disclosures) {
    const sourceFilingId = String(d.id);
    const existing = await findFilingBySourceId('judiciary_disclosure', sourceFilingId);

    const filing = await upsertFiling({
      source: 'judiciary_disclosure',
      source_filing_id: sourceFilingId,
      person_id: personDbId,
      filed_at: d.date_created ? new Date(d.date_created) : null,
      document_url: d.filepath ? d.filepath : `${BASE}/financial-disclosures/${d.id}/`,
      raw_metadata: d as any,
    });
    if (!existing) filingsNew++;

    // Pull per-investment line items
    const investments = await clFetchAll<InvestmentRow>(
      `${BASE}/api/rest/v4/investments/?financial_disclosure=${d.id}&page_size=200`,
    );

    let extracted = 0;
    for (const inv of investments) {
      if (!inv.transaction_during_reporting_period && !inv.transaction_date) continue;
      if (inv.redacted || !inv.description) continue;

      const txnType = classifyJudicialTransaction(inv.transaction_during_reporting_period);
      const range = jdrValueRange(inv.transaction_value_code);
      const ticker = extractTicker(inv.description);
      const transactionDate = inv.transaction_date
        ? new Date(inv.transaction_date)
        : filing.filed_at;
      if (!transactionDate || Number.isNaN(transactionDate.getTime())) continue;

      const trade: NewTrade = {
        person_id: personDbId,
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
        amount_estimate: null,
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
      if (row) extracted++;
    }
    tradesInserted += extracted;
    await markFilingProcessed(filing.id, extracted);
  }

  return { filingsNew, tradesInserted };
}

export async function fetchAndIngest(): Promise<{
  justicesSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('judiciary_disclosure');
  let filingsNew = 0;
  let tradesInserted = 0;

  try {
    log.info('Listing active SCOTUS justices via CourtListener');
    const justices = await listActiveScotusJustices();
    log.info({ count: justices.length, names: justices.map((j) => `${j.name_first} ${j.name_last}`) });

    for (const cl of justices) {
      const fullName = [cl.name_first, cl.name_middle, cl.name_last, cl.name_suffix]
        .filter(Boolean)
        .join(' ')
        .trim();
      try {
        // Upsert person — match on full_name + person_type and also retro-fix
        // any existing federal_judge record with the same name (Sotomayor /
        // Thomas etc. were created with the wrong type earlier).
        const personValues: NewPerson = {
          slug: '',
          person_type: 'supreme_court_justice',
          full_name: fullName,
          first_name: cl.name_first,
          last_name: cl.name_last,
          suffix: cl.name_suffix,
          party: null,
          state: null,
          district: null,
          chamber: null,
          court: 'Supreme Court of the United States',
          cik: null,
          issuer_cik: null,
          issuer_ticker: null,
          issuer_name: null,
          insider_title: null,
          is_director: null,
          is_officer: null,
          is_ten_percent_owner: null,
          title: 'Supreme Court Justice',
          photo_url: null,
          official_url: `${BASE}/person/${cl.id}/`,
          estimated_pnl_usd: null,
          win_rate: null,
        };

        // Reclassify any existing federal_judge row with this name first
        await db
          .updateTable('people')
          .set({
            person_type: 'supreme_court_justice',
            title: 'Supreme Court Justice',
            court: 'Supreme Court of the United States',
            updated_at: new Date(),
          })
          .where('full_name', '=', fullName)
          .where('person_type', '=', 'federal_judge')
          .execute();

        const person = await upsertPerson(personValues, ['full_name', 'person_type']);

        const result = await syncJusticeDisclosures(cl, person.id);
        filingsNew += result.filingsNew;
        tradesInserted += result.tradesInserted;

        if (result.tradesInserted > 0) {
          await refreshPersonStats(person.id);
        } else {
          // Even if no new trades, refresh stats because the reclassification
          // may have moved trades over.
          await refreshPersonStats(person.id);
        }
      } catch (err: any) {
        log.error(
          { judge: fullName, err: err.message },
          'Failed to sync SCOTUS justice',
        );
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: justices.length,
      filings_new: filingsNew,
      trades_inserted: tradesInserted,
    });
    log.info(
      { justicesSeen: justices.length, filingsNew, tradesInserted },
      'SCOTUS sync complete',
    );
    return { justicesSeen: justices.length, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  fetchAndIngest()
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'SCOTUS sync failed');
      process.exit(1);
    });
}
