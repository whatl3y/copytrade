/**
 * Executive Branch financial disclosures via whitehouse.gov.
 *
 * The White House publishes annual OGE 278 disclosures and 278-T Periodic
 * Transaction Reports as PDFs on https://www.whitehouse.gov/disclosures/.
 *
 * The page mixes (a) annual reports — `<Lastname-Firstname>.pdf` — with
 * (b) periodic transaction reports — `<...>-Periodic-Transaction-Report-...pdf`
 * inside `<details>` blocks. This ingester walks the page, parses PTR PDF
 * names for the person and date, and registers each as a filing.
 *
 * Per-trade extraction is left as a follow-on: many White House PTRs
 * (e.g. the President's) are scanned-image PDFs with no text layer, which
 * means the House PTR text-parser hits 0 trades. Layered OCR or LLM
 * extraction would be required. For now we populate `people` +
 * `filings` so the executive_branch category exists, even if the trade
 * table per person stays empty until a vision-based extractor is added.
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
import { fetchBuffer, fetchText } from '../libs/http';
import { parseOgePtrBuffer } from '../libs/ogePtrPdfParser';

const DISCLOSURES_URL = 'https://www.whitehouse.gov/disclosures/';

interface PtrLink {
  url: string;
  filename: string;
  /** Best-effort person name parsed from the PTR filename. */
  personName: string;
  /** Filing date parsed from the filename, or null if unrecognized. */
  filedAt: Date | null;
}

/**
 * Pull all <a href="...Periodic-Transaction-Report...pdf"> links from the
 * disclosures page. Returns one entry per PTR.
 */
function extractPtrLinks(html: string): PtrLink[] {
  const links: PtrLink[] = [];
  const seen = new Set<string>();
  const re = /href="([^"]*Periodic-Transaction-Report[^"]*\.pdf)"/gi;
  for (const m of html.matchAll(re)) {
    const url = m[1];
    if (seen.has(url)) continue;
    seen.add(url);
    const filename = decodeURIComponent(url.split('/').pop() || url);
    const { personName, filedAt } = parsePtrFilename(filename);
    if (!personName) continue;
    links.push({ url, filename, personName, filedAt });
  }
  return links;
}

/**
 * Filenames follow patterns like:
 *   "President-Donald-J.-Trump-Periodic-Transaction-Report-05.08.26-1.pdf"
 *   "Zinberg-Joel-Periodic-Transaction-Report-12.15.25.pdf"
 *   "Zinberg-Joel-Periodic-Transaction-Report-–-07.22.25.pdf"
 * Person name is everything before "-Periodic-Transaction-Report".
 * Date is at the end, MM.DD.YY format.
 */
function parsePtrFilename(filename: string): { personName: string; filedAt: Date | null } {
  const base = filename.replace(/\.pdf$/i, '');
  const splitIdx = base.indexOf('Periodic-Transaction-Report');
  if (splitIdx <= 0) return { personName: '', filedAt: null };

  const personPart = base
    .slice(0, splitIdx)
    .replace(/[-_]+$/g, '')
    .replace(/-/g, ' ')
    .trim();
  const personName = personPart.replace(/\s+/g, ' ').trim();

  // Date: MM.DD.YY or MM.DD.YYYY (or M.DD.YY) somewhere in the trailer
  const dateMatch = base
    .slice(splitIdx)
    .match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
  let filedAt: Date | null = null;
  if (dateMatch) {
    const mm = Number(dateMatch[1]);
    const dd = Number(dateMatch[2]);
    let yyyy = Number(dateMatch[3]);
    if (yyyy < 100) yyyy += 2000;
    filedAt = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (!Number.isFinite(filedAt.getTime())) filedAt = null;
  }
  return { personName, filedAt };
}

async function processPtr(link: PtrLink): Promise<{ filingsNew: number; tradesInserted: number; touchedPersonId?: number }> {
  // Idempotent per URL
  const sourceFilingId = link.url;
  const existing = await findFilingBySourceId('oge_278t', sourceFilingId);
  if (existing?.processed_at) return { filingsNew: 0, tradesInserted: 0 };

  const personValues: NewPerson = {
    slug: '',
    person_type: 'executive_branch',
    full_name: link.personName,
    first_name: null,
    last_name: null,
    suffix: null,
    party: null,
    state: null,
    district: null,
    chamber: null,
    court: null,
    cik: null,
    issuer_cik: null,
    issuer_ticker: null,
    issuer_name: null,
    insider_title: null,
    is_director: null,
    is_officer: null,
    is_ten_percent_owner: null,
    title: 'Executive Branch Official',
    photo_url: null,
    official_url: 'https://www.whitehouse.gov/disclosures/',
    estimated_pnl_usd: null,
    win_rate: null,
  };
  const person = await upsertPerson(personValues, ['full_name', 'person_type']);

  const filing = await upsertFiling({
    source: 'oge_278t',
    source_filing_id: sourceFilingId,
    person_id: person.id,
    filed_at: link.filedAt,
    document_url: link.url,
    raw_metadata: { filename: link.filename } as any,
  });
  const filingsNew = existing ? 0 : 1;

  // Use the OGE 278-T specific parser. Text-extractable PDFs return clean
  // rows; scanned-image PDFs (President's PTRs, etc.) return 0 trades and
  // we mark the filing accordingly so the worker doesn't loop on them.
  let tradesInserted = 0;
  try {
    const buf = await fetchBuffer(link.url);
    const parsed = await parseOgePtrBuffer(buf);
    for (const t of parsed.transactions) {
      const assetType = t.ticker
        ? 'stock'
        : /(\b(TREASURY|TSY|NOTE|BOND|MUNI|REV|GENERAL OBLIGATION|G\.O\.|FREDDIE|FNMA|GNMA|TIPS)\b)/i.test(
              t.description,
            )
          ? 'bond'
          : 'other';
      const trade: NewTrade = {
        person_id: person.id,
        filing_id: filing.id,
        source: 'oge_278t',
        source_trade_id: `${sourceFilingId}:${t.rowNum}`,
        ticker: t.ticker,
        asset_name: t.description.slice(0, 500),
        asset_type: assetType as any,
        transaction_type: t.transactionType as any,
        transaction_date: t.transactionDate,
        disclosure_date: filing.filed_at,
        amount_min: t.amountMin != null ? t.amountMin.toFixed(2) : null,
        amount_max: t.amountMax != null ? t.amountMax.toFixed(2) : null,
        amount_estimate: null,
        shares: null,
        price_per_share: null,
        amount_exact: null,
        option_strike: null,
        option_expiry: null,
        option_type: null,
        owner: 'self',
        comment: null,
        raw_data: t as any,
      };
      const row = await insertTradeIfNew(trade);
      if (row) tradesInserted++;
    }
  } catch (err: any) {
    log.warn({ url: link.url, err: err.message }, 'OGE 278-T parse failed');
  }

  await markFilingProcessed(
    filing.id,
    tradesInserted,
    tradesInserted === 0 ? 'no trades extracted (likely scanned PDF)' : undefined,
  );

  return {
    filingsNew,
    tradesInserted,
    touchedPersonId: tradesInserted > 0 ? person.id : undefined,
  };
}

export async function fetchAndIngest(): Promise<{
  ptrsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('oge_278t');
  let ptrsSeen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;
  const touched = new Set<number>();

  try {
    log.info({ url: DISCLOSURES_URL }, 'Fetching White House disclosures index');
    const html = await fetchText(DISCLOSURES_URL);
    const links = extractPtrLinks(html);
    ptrsSeen = links.length;
    log.info({ ptrs: links.length }, 'Found exec PTR links');

    // Sequential with a small polite delay between fetches.
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      try {
        const result = await processPtr(link);
        filingsNew += result.filingsNew;
        tradesInserted += result.tradesInserted;
        if (result.touchedPersonId) touched.add(result.touchedPersonId);
        if (result.filingsNew > 0 || result.tradesInserted > 0) {
          log.info(
            { person: link.personName, filing: link.filename, trades: result.tradesInserted },
            'Registered exec PTR',
          );
        }
      } catch (err: any) {
        log.error({ url: link.url, err: err.message }, 'Failed to process exec PTR');
      }
      // Be polite to whitehouse.gov
      if (i < links.length - 1) await new Promise((r) => setTimeout(r, 200));
    }

    for (const id of touched) {
      try {
        await refreshPersonStats(id);
      } catch (err: any) {
        log.error({ id, err: err.message }, 'Failed to refresh exec stats');
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: ptrsSeen,
      filings_new: filingsNew,
      trades_inserted: tradesInserted,
    });
    log.info({ ptrsSeen, filingsNew, tradesInserted }, 'White House exec sync complete');
    return { ptrsSeen, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  fetchAndIngest()
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'White House exec sync failed');
      process.exit(1);
    });
}
