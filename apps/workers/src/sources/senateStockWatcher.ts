/**
 * Senator data via the Senate Stock Watcher community data dump.
 *
 * Source:  https://github.com/timothycarambat/senate-stock-watcher-data
 *          (CC-licensed mirror of every Senate PTR parsed since 2012)
 * Format:  flat JSON array of transaction objects, one per trade.
 *
 * The official Senate eFD scraper (sources/senatePtr.ts) handles the live
 * delta; this importer is for the historical bulk backfill. Run once on
 * setup, then rely on the eFD scraper for freshness.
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
} from '@copytrade/core';
import { plainFetch } from '../libs/http';
import { parseDisclosureRange, classifyTransaction } from '../libs/amounts';

const DATA_URL =
  'https://raw.githubusercontent.com/timothycarambat/senate-stock-watcher-data/master/aggregate/all_transactions.json';

interface SswTransaction {
  transaction_date: string;       // "MM/DD/YYYY"
  owner: string;                  // "Self" | "Spouse" | "Joint" | "Child" | "--"
  ticker: string | null;
  asset_description: string;
  asset_type: string;
  type: string;                   // "Purchase" | "Sale (Full)" | "Sale (Partial)" | "Exchange"
  amount: string;
  comment: string;
  senator: string;
  ptr_link: string;
}

const OWNER_MAP: Record<string, 'self' | 'spouse' | 'joint' | 'dependent' | 'trust'> = {
  Self: 'self',
  Spouse: 'spouse',
  Joint: 'joint',
  Child: 'dependent',
  Dependent: 'dependent',
};

function parseUSDate(s: string): Date | null {
  if (!s) return null;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}

function mapAssetType(raw: string): string {
  const v = (raw || '').toLowerCase();
  if (v.includes('stock')) return 'stock';
  if (v.includes('option')) return 'option';
  if (v.includes('bond') || v.includes('note') || v.includes('treasur') || v.includes('gov')) return 'bond';
  if (v.includes('etf')) return 'etf';
  if (v.includes('mutual')) return 'mutual_fund';
  if (v.includes('crypto')) return 'crypto';
  return 'other';
}

function extractPtrAccession(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/\/(?:ptr|annual|ext)\/([a-f0-9-]{20,})/i);
  return m ? m[1] : null;
}

/** Best-effort name split — Senate Stock Watcher uses "First M. Last" format. */
function nameParts(full: string): { first: string | null; last: string | null } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: null, last: null };
  if (parts.length === 1) return { first: null, last: parts[0] };
  return { first: parts[0], last: parts[parts.length - 1] };
}

export async function fetchAndIngest(): Promise<{
  recordsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('senate_ptr');
  let recordsSeen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;

  try {
    log.info({ url: DATA_URL }, 'Downloading Senate Stock Watcher data dump');
    const res = await plainFetch(DATA_URL);
    if (!res.ok) throw new Error(`Senate Stock Watcher GET failed: ${res.status}`);
    const all = (await res.json()) as SswTransaction[];
    recordsSeen = all.length;
    log.info({ records: all.length }, 'Parsed Senate Stock Watcher dump');

    // Group transactions by ptr_link so we create one filing per PTR document,
    // and assign every transaction within that PTR to it.
    const byPtr = new Map<string, SswTransaction[]>();
    for (const t of all) {
      if (!t.senator || !t.ptr_link) continue;
      const key = `${t.senator}::${t.ptr_link}`;
      if (!byPtr.has(key)) byPtr.set(key, []);
      byPtr.get(key)!.push(t);
    }
    log.info({ ptrs: byPtr.size }, 'Distinct PTR documents to ingest');

    const personCache = new Map<string, number>();      // senator → person.id
    const touched = new Set<number>();

    for (const [key, txns] of byPtr) {
      const first = txns[0];
      const senatorName = first.senator.trim();
      const ptrLink = first.ptr_link;

      // De-dup: a stable per-PTR id is the accession portion of the URL.
      const accession = extractPtrAccession(ptrLink) || ptrLink;
      const sourceFilingId = `ssw:${accession}`;
      const existing = await findFilingBySourceId('senate_ptr', sourceFilingId);
      if (existing?.processed_at) continue;

      try {
        // Person upsert
        let personId = personCache.get(senatorName);
        if (!personId) {
          const { first: firstN, last: lastN } = nameParts(senatorName);
          const personValues: NewPerson = {
            slug: '',
            person_type: 'senator',
            full_name: senatorName,
            first_name: firstN,
            last_name: lastN,
            suffix: null,
            party: null,
            state: null,
            district: null,
            chamber: 'senate',
            court: null,
            cik: null,
            issuer_cik: null,
            issuer_ticker: null,
            issuer_name: null,
            insider_title: null,
            is_director: null,
            is_officer: null,
            is_ten_percent_owner: null,
            title: 'U.S. Senator',
            photo_url: null,
            official_url: 'https://efdsearch.senate.gov/search/',
            estimated_pnl_usd: null,
            win_rate: null,
          };
          const person = await upsertPerson(personValues, ['full_name', 'chamber']);
          personId = person.id;
          personCache.set(senatorName, personId);
        }

        const earliestDate = txns
          .map((t) => parseUSDate(t.transaction_date))
          .filter((d): d is Date => !!d)
          .sort((a, b) => a.getTime() - b.getTime())[0];

        const filing = await upsertFiling({
          source: 'senate_ptr',
          source_filing_id: sourceFilingId,
          person_id: personId,
          filed_at: earliestDate ?? null,
          document_url: ptrLink,
          raw_metadata: { source: 'senate-stock-watcher', records: txns.length } as any,
        });
        if (!existing) filingsNew++;

        let extracted = 0;
        for (let i = 0; i < txns.length; i++) {
          const t = txns[i];
          const transactionDate = parseUSDate(t.transaction_date);
          if (!transactionDate) continue;

          const range = parseDisclosureRange(t.amount);
          const owner = OWNER_MAP[t.owner] || 'self';
          const trade: NewTrade = {
            person_id: personId,
            filing_id: filing.id,
            source: 'senate_ptr',
            source_trade_id: `${sourceFilingId}:${i}`,
            ticker: t.ticker && t.ticker !== '--' ? t.ticker.toUpperCase() : null,
            asset_name: (t.asset_description || '').slice(0, 500),
            asset_type: mapAssetType(t.asset_type) as any,
            transaction_type: classifyTransaction(t.type) as any,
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
            owner,
            comment: t.comment && t.comment !== '--' ? t.comment.slice(0, 500) : null,
            raw_data: t as any,
          };
          const inserted = await insertTradeIfNew(trade);
          if (inserted) extracted++;
        }

        tradesInserted += extracted;
        if (extracted > 0) touched.add(personId);
        await markFilingProcessed(filing.id, extracted);
      } catch (err: any) {
        log.error({ key, err: err.message }, 'Failed to ingest SSW PTR');
      }
    }

    for (const id of touched) {
      try {
        await refreshPersonStats(id);
      } catch (err: any) {
        log.error({ id, err: err.message }, 'Failed to refresh senator stats');
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: byPtr.size,
      filings_new: filingsNew,
      trades_inserted: tradesInserted,
    });
    log.info(
      { records: recordsSeen, ptrs: byPtr.size, filingsNew, tradesInserted },
      'Senate Stock Watcher backfill complete',
    );
    return { recordsSeen, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  fetchAndIngest()
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'Senate Stock Watcher backfill failed');
      process.exit(1);
    });
}
