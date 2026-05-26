/**
 * Senate eFD live scraper, Playwright edition.
 *
 * Pre-history: an HTTP-only scraper that POSTed the agreement form and called
 * /search/report/data/ directly. Worked briefly, then started returning 403
 * "Access Denied" responses with Akamai reference IDs — efdsearch.senate.gov
 * is behind Akamai Bot Manager and HTTP clients (regardless of User-Agent)
 * are now blocked.
 *
 * Current approach:
 *   1) Stealth Chromium (see libs/efdBrowser.ts) accepts the agreement once
 *      and persists its session to disk.
 *   2) Inside the browser context we call /search/report/data/ via
 *      page.evaluate(fetch(...)) so the request inherits the real browser's
 *      _abck cookie + sensor data.
 *   3) For each PTR result we visit the individual report URL and parse the
 *      transaction table out of the HTML — getting actual per-trade data
 *      instead of just registering the filing.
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
import { openEfdSession, jitterWait, randomDelay } from '../libs/efdBrowser';
import { parseDisclosureRange, classifyTransaction } from '../libs/amounts';
import type { Page } from 'playwright';

const BASE = 'https://efdsearch.senate.gov';

interface SenateSearchRow {
  firstName: string;
  lastName: string;
  fullName: string;        // From the link text — usually "Last, First"
  party: string | null;
  state: string | null;
  reportType: string;
  reportUrl: string;
  reportTitle: string;
  filingDate: Date | null;
}

interface ParsedTrade {
  owner: 'self' | 'spouse' | 'joint' | 'dependent' | 'trust';
  ticker: string | null;
  assetName: string;
  assetType: string;
  transactionType: string;
  transactionDate: Date | null;
  amountMin: number | null;
  amountMax: number | null;
  comment: string | null;
}

const OWNER_MAP: Record<string, ParsedTrade['owner']> = {
  Self: 'self',
  Spouse: 'spouse',
  Joint: 'joint',
  Child: 'dependent',
  'Dependent Child': 'dependent',
  DC: 'dependent',
  SP: 'spouse',
  JT: 'joint',
};

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * eFD's /search/report/data/ endpoint validates the submitted_start_date
 * format STRICTLY. Any format other than "MM/DD/YYYY HH:MM:SS" causes the
 * server to return a 503 with the generic "U.S. Senate: Site Under
 * Maintenance" page — even when the rest of the site is up. This format
 * matches what the in-page form sends when you click Search in a browser.
 *
 * Bracket with empty-end-date to leave the upper bound open.
 */
function efdDate(d: Date): string {
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${mm}/${dd}/${yyyy} 00:00:00`;
}

function parseUSDate(s: string | null | undefined): Date | null {
  if (!s) return null;
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}

function stripHtml(s: string): string {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Call /search/report/data/ via fetch() inside the browser context so the
 * request inherits the live Akamai cookies. Returns the raw rows array.
 *
 * eFD's DataTables endpoint takes a date range, report-type filter, and
 * standard DataTables pagination params (start, length).
 */
async function searchReports(
  page: Page,
  fromDate: string,
  toDate: string,
  start: number,
  length: number,
  reportTypes: number[],
): Promise<{ rows: string[][]; total: number }> {
  // Refresh the CSRF cookie before each call
  const csrf = await page.evaluate(() => {
    const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return m ? m[1] : '';
  });

  const result = await page.evaluate(
    async ({ csrf, fromDate, toDate, start, length, reportTypes }) => {
      const body = new URLSearchParams();
      body.set('start', String(start));
      body.set('length', String(length));
      body.set('report_types', JSON.stringify(reportTypes));
      body.set('filer_types', '[]');
      body.set('submitted_start_date', fromDate);
      body.set('submitted_end_date', toDate);
      body.set('candidate_state', '');
      body.set('senator_state', '');
      body.set('office_id', '');
      body.set('first_name', '');
      body.set('last_name', '');
      body.set('csrfmiddlewaretoken', csrf);

      const res = await fetch('/search/report/data/', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-CSRFToken': csrf,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          Referer: location.origin + '/search/',
        },
        body: body.toString(),
      });
      const status = res.status;
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      // Detect Senate's targeted maintenance state inside the browser so the
      // signal doesn't get truncated when we slice for logging.
      const isMaintenance = /Site Under Maintenance/i.test(text);
      return { status, text: text.slice(0, 1200), json, isMaintenance };
    },
    { csrf, fromDate, toDate, start, length, reportTypes },
  );

  if (result.status !== 200 || !result.json) {
    // The Senate periodically takes /search/report/data/ down for maintenance
    // while keeping the rest of efdsearch.senate.gov serving 200 (we see
    // <title>U.S. Senate: Site Under Maintenance</title>). Detect that
    // specifically so the worker can soft-fail and retry later instead of
    // logging a stack trace each tick.
    if (result.isMaintenance || /Site Under Maintenance/i.test(result.text)) {
      const err = new Error(
        'Senate eFD /search/report/data/ is in maintenance — will retry next interval',
      );
      (err as any).code = 'EFD_MAINTENANCE';
      throw err;
    }
    log.warn(
      { status: result.status, bodySnippet: result.text.slice(0, 400) },
      'eFD search rejected — sample of response body',
    );
    throw new Error(`eFD search returned ${result.status}`);
  }
  return {
    rows: (result.json.data || result.json.aaData || []) as string[][],
    total: Number(result.json.recordsTotal || 0),
  };
}

/**
 * eFD's actual row shape (verified via live API call):
 *   [0] firstName       — "Bernie "
 *   [1] lastName        — "Moreno"
 *   [2] fullName        — "Moreno, Bernardo (Senator)"
 *   [3] reportLinkHtml  — '<a href="/search/view/ptr/<uuid>/" target="_blank">Periodic Transaction Report for MM/DD/YYYY</a>'
 *   [4] filingDate      — "05/22/2026"
 *
 * URL paths are either `/search/view/ptr/<uuid>/` (e-filed HTML — parseable
 * via the report-page scraper below) or `/search/view/paper/<uuid>/` (paper
 * PDF scan — we register the filing but can't extract trade rows without
 * OCR; mirrors what we do for scanned House PTRs).
 */
function parseSearchRow(row: string[]): SenateSearchRow | null {
  if (!row || row.length < 5) return null;
  const firstName = stripHtml(row[0]);
  const lastName = stripHtml(row[1]);
  const fullName = stripHtml(row[2]);
  const reportHtml = row[3];
  const filingDate = parseUSDate(stripHtml(row[4] ?? ''));

  const linkMatch = reportHtml.match(/<a[^>]+href=['"]([^'"]+)['"][^>]*>([^<]*)<\/a>/i);
  const href = linkMatch ? linkMatch[1] : '';
  const reportUrl = href.startsWith('http') ? href : `${BASE}${href}`;
  const reportTitle = linkMatch ? stripHtml(linkMatch[2]) : 'Periodic Transaction Report';
  // Infer reportType from the URL path — "/ptr/" e-filed vs "/paper/" scanned
  const reportType = /\/paper\//i.test(href) ? 'Paper PTR' : 'PTR';

  return {
    firstName,
    lastName,
    fullName,
    // The Sanitized result rows don't carry party/state in this column
    // shape — we leave them null and upsertPerson backfills them later
    // if another source supplies them.
    party: null,
    state: null,
    reportType,
    reportUrl,
    reportTitle,
    filingDate,
  };
}

/**
 * Fetch one HTML PTR report and parse all transaction rows out of it.
 * Returns an empty array if the report is paper-only (no machine-readable
 * table) — the caller still registers the filing.
 */
async function fetchAndParseReport(page: Page, reportUrl: string): Promise<ParsedTrade[]> {
  try {
    await page.goto(reportUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch (err: any) {
    log.warn({ reportUrl, err: err.message }, 'Failed to load eFD report page');
    return [];
  }
  await jitterWait(800);

  // Many PTR reports have multiple "Next page" links inside the report
  // viewer. We accumulate rows across all pages by following them.
  const trades: ParsedTrade[] = [];
  for (let pageNum = 1; pageNum <= 50; pageNum++) {
    const rows = await page.evaluate(() => {
      const result: Array<{
        owner: string;
        ticker: string;
        asset: string;
        assetType: string;
        txnType: string;
        date: string;
        amount: string;
        comment: string;
      }> = [];
      // The transaction table on a PTR view has class "table-striped" or
      // similar; the column order is consistent across e-filed reports.
      const tables = Array.from(document.querySelectorAll('table'));
      for (const tbl of tables) {
        const headers = Array.from(tbl.querySelectorAll('th')).map((h) =>
          (h.textContent || '').toLowerCase().trim(),
        );
        if (
          !headers.some((h) => h.includes('asset')) ||
          !headers.some((h) => h.includes('amount'))
        ) continue;

        const idxAsset = headers.findIndex((h) => h.includes('asset'));
        const idxOwner = headers.findIndex((h) => h.includes('owner'));
        const idxType = headers.findIndex((h) =>
          h === 'type' || h.includes('transaction type'),
        );
        const idxDate = headers.findIndex((h) =>
          h.includes('transaction date') || h === 'date',
        );
        const idxAmount = headers.findIndex((h) => h.includes('amount'));
        const idxComment = headers.findIndex((h) => h.includes('comment'));
        const idxTicker = headers.findIndex((h) =>
          h.includes('ticker') || h.includes('symbol'),
        );

        const bodyRows = Array.from(tbl.querySelectorAll('tbody tr'));
        for (const tr of bodyRows) {
          const cells = Array.from(tr.querySelectorAll('td')).map((td) =>
            (td.textContent || '').trim().replace(/\s+/g, ' '),
          );
          if (cells.length < 3) continue;

          // Asset cell often contains "<asset name> [type code]" or a nested
          // <a>; just keep the trimmed text.
          const assetCell = idxAsset >= 0 ? cells[idxAsset] : cells[1] || '';
          const tickerCell = idxTicker >= 0 ? cells[idxTicker] : '';
          // Some templates use a single "Asset" column with ticker inline:
          //   "Apple Inc. (AAPL) ST"
          let ticker = tickerCell;
          if (!ticker) {
            const m = assetCell.match(/\(([A-Z][A-Z0-9.\-]{0,7})\)/);
            ticker = m ? m[1] : '';
          }
          const assetTypeMatch = assetCell.match(/\[([A-Z]{1,4})\]/);
          const assetType = assetTypeMatch ? assetTypeMatch[1] : '';

          result.push({
            owner: idxOwner >= 0 ? cells[idxOwner] : '',
            ticker,
            asset: assetCell,
            assetType,
            txnType: idxType >= 0 ? cells[idxType] : '',
            date: idxDate >= 0 ? cells[idxDate] : '',
            amount: idxAmount >= 0 ? cells[idxAmount] : '',
            comment: idxComment >= 0 ? cells[idxComment] : '',
          });
        }
      }
      return result;
    });

    for (const r of rows) {
      const owner = OWNER_MAP[r.owner] || 'self';
      const date = parseUSDate(r.date);
      const range = parseDisclosureRange(r.amount);
      if (!date) continue;
      trades.push({
        owner,
        ticker: r.ticker && r.ticker !== '--' ? r.ticker.toUpperCase() : null,
        assetName: r.asset.replace(/\s*\[[A-Z]{1,4}\]\s*$/, '').trim().slice(0, 500),
        assetType: r.assetType,
        transactionType: classifyTransaction(r.txnType),
        transactionDate: date,
        amountMin: range ? range.min : null,
        amountMax: range ? range.max : null,
        comment: r.comment && r.comment !== '--' ? r.comment.slice(0, 500) : null,
      });
    }

    // Try to find a "next page" link inside the report viewer.
    const nextHref = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a'));
      const next = links.find((a) => /next page|next ?»|next →/i.test(a.textContent || ''));
      return next?.getAttribute('href') || null;
    });
    if (!nextHref) break;

    const nextUrl = nextHref.startsWith('http') ? nextHref : `${BASE}${nextHref}`;
    if (nextUrl === reportUrl) break;
    try {
      await page.goto(nextUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await jitterWait(600);
    } catch {
      break;
    }
  }

  return trades;
}

function mapAssetType(code: string, raw: string): string {
  const c = (code || '').toUpperCase();
  if (c === 'ST') return 'stock';
  if (c === 'OP') return 'option';
  if (c === 'MF' || c === 'IF') return 'mutual_fund';
  if (c === 'ET') return 'etf';
  if (c === 'GS' || c === 'CB' || c === 'MU' || c === 'CO') return 'bond';
  if (c === 'CY') return 'crypto';
  const v = (raw || '').toLowerCase();
  if (v.includes('stock')) return 'stock';
  if (v.includes('bond') || v.includes('note') || v.includes('treasur')) return 'bond';
  if (v.includes('etf')) return 'etf';
  if (v.includes('mutual')) return 'mutual_fund';
  if (v.includes('option')) return 'option';
  return 'other';
}

export async function fetchAndIngest(
  daysBack = 30,
  maxPages = 20,
): Promise<{ filingsSeen: number; filingsNew: number; tradesInserted: number }> {
  const run = await startSyncRun('senate_ptr');
  let filingsSeen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;
  const touched = new Set<number>();

  const session = await openEfdSession();
  try {
    const to = new Date();
    const from = new Date(to.getTime() - daysBack * 86_400_000);
    const fromStr = efdDate(from);
    const toStr = ''; // empty = open upper bound; eFD requires this format
    log.info({ from: fromStr, fromIso: isoDate(from), to: isoDate(to) }, 'Searching Senate eFD for PTRs');

    // Report-type ids in eFD:
    //   11 = Periodic Transaction Report (PTR)
    //   7  = Annual Report
    // We're after PTRs here; annuals are handled by their own flow.
    const reportTypes = [11];
    const pageSize = 25;

    let start = 0;
    for (let p = 0; p < maxPages; p++) {
      const { rows, total } = await searchReports(
        session.page,
        fromStr,
        toStr,
        start,
        pageSize,
        reportTypes,
      );
      if (p === 0) log.info({ total }, 'eFD reported total matching reports');
      if (!rows.length) break;
      filingsSeen += rows.length;

      for (const raw of rows) {
        const row = parseSearchRow(raw);
        if (!row || !row.reportUrl) continue;

        let source: FilingSource = 'senate_ptr';
        if (row.reportType.toLowerCase().includes('annual')) source = 'senate_annual';

        const sourceFilingId = row.reportUrl.replace(BASE, '');
        const existing = await findFilingBySourceId(source, sourceFilingId);
        if (existing?.processed_at) continue;

        try {
          // Upsert person
          const fullName =
            row.firstName && row.lastName
              ? `${row.firstName} ${row.lastName}`
              : row.fullName.replace(/\s*\([A-Z]-[A-Z]{2}\)\s*$/, '').trim();
          const personValues: NewPerson = {
            slug: '',
            person_type: 'senator',
            full_name: fullName,
            first_name: row.firstName || null,
            last_name: row.lastName || null,
            suffix: null,
            party: row.party,
            state: row.state,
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

          // Register the filing
          const filing = await upsertFiling({
            source,
            source_filing_id: sourceFilingId,
            person_id: person.id,
            filed_at: row.filingDate,
            document_url: row.reportUrl,
            raw_metadata: row as any,
          });
          if (!existing) filingsNew++;

          // Fetch + parse the full report for per-trade data
          const trades = await fetchAndParseReport(session.page, row.reportUrl);
          let extracted = 0;
          for (let i = 0; i < trades.length; i++) {
            const t = trades[i];
            if (!t.transactionDate) continue;
            const trade: NewTrade = {
              person_id: person.id,
              filing_id: filing.id,
              source,
              source_trade_id: `${sourceFilingId}:${i}`,
              ticker: t.ticker,
              asset_name: t.assetName,
              asset_type: mapAssetType(t.assetType, t.assetName) as any,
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
              owner: t.owner,
              comment: t.comment,
              raw_data: t as any,
            };
            const row2 = await insertTradeIfNew(trade);
            if (row2) extracted++;
          }
          tradesInserted += extracted;
          if (extracted > 0) touched.add(person.id);
          await markFilingProcessed(
            filing.id,
            extracted,
            extracted === 0 ? 'no parseable transactions (paper report?)' : undefined,
          );
          log.info(
            { person: fullName, source, sourceFilingId, trades: extracted },
            'Processed Senate PTR',
          );
        } catch (err: any) {
          log.error({ err: err.message, row: raw }, 'Failed to process Senate row');
        }

        // Human-paced pause between report views
        await new Promise((r) => setTimeout(r, randomDelay(1200)));
      }

      start += rows.length;
      if (start >= total) break;
      // Pause between search pages too
      await jitterWait(2000);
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
      filings_seen: filingsSeen,
      filings_new: filingsNew,
      trades_inserted: tradesInserted,
    });
    log.info({ filingsSeen, filingsNew, tradesInserted }, 'Senate eFD sync complete');
    return { filingsSeen, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    // Maintenance is a soft failure — the scheduler will retry on its own
    // interval. Log a single info-level line instead of an error stack.
    if (err?.code === 'EFD_MAINTENANCE') {
      log.info({ msg: err.message }, 'eFD maintenance — skipping run');
    } else {
      throw err;
    }
    return { filingsSeen, filingsNew, tradesInserted };
  } finally {
    await session.close();
  }
}

if (require.main === module) {
  const days = process.argv[2] ? Number(process.argv[2]) : 30;
  const pages = process.argv[3] ? Number(process.argv[3]) : 20;
  fetchAndIngest(days, pages)
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'Senate eFD scrape failed');
      process.exit(1);
    });
}
