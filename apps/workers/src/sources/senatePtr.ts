/**
 * US Senate eFD ingester.
 *
 * The Senate's Electronic Financial Disclosure search at
 *   https://efdsearch.senate.gov/search/
 * sits behind a click-through ToS agreement. The flow is:
 *   1. GET /search/home/        — receive csrftoken cookie
 *   2. POST /search/home/       — accept agreement, persist session
 *   3. POST /search/report/data/ — search for filings in a date range
 *
 * Each result row includes the senator's name, party, state, the report ID,
 * the filing date, and a link to the report (HTML for e-filings post-2012,
 * PDF for paper filings).
 *
 * Like House PTRs, this ingester registers filings + creates people, but
 * leaves transaction-level extraction (HTML/PDF parsing) for future work.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { CookieJar } from 'tough-cookie';
import {
  log,
  upsertPerson,
  upsertFiling,
  findFilingBySourceId,
  startSyncRun,
  completeSyncRun,
  failSyncRun,
  type NewPerson,
  type FilingSource,
} from '@copytrade/core';
import { config } from '@copytrade/core';

const BASE = 'https://efdsearch.senate.gov';

interface SenateRow {
  firstName: string;
  lastName: string;
  fullName: string;
  party: string | null;
  state: string | null;
  reportType: string;
  reportLink: string;     // raw HTML <a href="..."> snippet
  reportUrl: string;      // extracted href
  reportTitle: string;    // extracted link text
  filingDate: string;     // ISO yyyy-mm-dd
}

function extractCookieValue(setCookieHeaders: string[], name: string): string | null {
  for (const sc of setCookieHeaders) {
    const m = sc.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    if (m) return m[1];
  }
  return null;
}

class SenateClient {
  private jar = new CookieJar();
  private csrfToken: string | null = null;
  private agreed = false;

  private async cookieHeader(url: string): Promise<string> {
    return this.jar.getCookieString(url);
  }

  private async ingestSetCookie(url: string, res: Response): Promise<void> {
    const raw = (res.headers as any).getSetCookie?.() as string[] | undefined;
    const list = raw && raw.length ? raw : splitSetCookie(res.headers.get('set-cookie'));
    for (const sc of list) {
      try {
        await this.jar.setCookie(sc, url);
      } catch {
        // ignore malformed cookies
      }
    }
  }

  async ensureSession(): Promise<void> {
    if (this.agreed) return;

    const homeUrl = `${BASE}/search/home/`;
    const homeRes = await fetch(homeUrl, {
      method: 'GET',
      headers: {
        'User-Agent': config.sources.secUserAgent,
        Accept: 'text/html',
      },
    });
    if (!homeRes.ok) throw new Error(`Senate home GET failed: ${homeRes.status}`);
    await this.ingestSetCookie(homeUrl, homeRes);
    const homeBody = await homeRes.text();

    // Extract CSRF from cookie and from the form input on the page
    const cookieToken = await this.getCookieValue(homeUrl, 'csrftoken');
    const formMatch = homeBody.match(
      /name=['"]csrfmiddlewaretoken['"]\s+value=['"]([^'"]+)['"]/,
    );
    const formToken = formMatch ? formMatch[1] : null;
    this.csrfToken = cookieToken || formToken;
    if (!this.csrfToken) throw new Error('Could not obtain Senate eFD CSRF token');

    const body = new URLSearchParams();
    body.set('csrfmiddlewaretoken', this.csrfToken);
    body.set('prohibition_agreement', '1');

    const postRes = await fetch(homeUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'User-Agent': config.sources.secUserAgent,
        Accept: 'text/html',
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: homeUrl,
        Origin: BASE,
        Cookie: await this.cookieHeader(homeUrl),
        'X-CSRFToken': this.csrfToken,
      },
      body: body.toString(),
    });
    await this.ingestSetCookie(homeUrl, postRes);
    if (postRes.status >= 400) {
      throw new Error(`Senate eFD agreement POST failed: ${postRes.status}`);
    }
    this.agreed = true;
  }

  private async getCookieValue(url: string, name: string): Promise<string | null> {
    const cookies = await this.jar.getCookies(url);
    const found = cookies.find((c) => c.key === name);
    return found?.value || null;
  }

  /**
   * Search the eFD database for filings within a date window.
   * Returns the raw aaData[] rows (each is an array of fields).
   */
  async searchFilings(fromDate: string, toDate: string): Promise<string[][]> {
    await this.ensureSession();
    const dataUrl = `${BASE}/search/report/data/`;

    // Map back to the up-to-date CSRF in case the server rotated it
    const cookieToken = await this.getCookieValue(dataUrl, 'csrftoken');
    if (cookieToken) this.csrfToken = cookieToken;

    const body = new URLSearchParams();
    body.set('start', '0');
    body.set('length', '100');
    body.set('report_types', '[11]'); // PTR
    body.set('filer_types', '[]');
    body.set('submitted_start_date', fromDate);
    body.set('submitted_end_date', toDate);
    body.set('candidate_state', '');
    body.set('senator_state', '');
    body.set('office_id', '');
    body.set('first_name', '');
    body.set('last_name', '');
    body.set('csrfmiddlewaretoken', this.csrfToken || '');

    const res = await fetch(dataUrl, {
      method: 'POST',
      headers: {
        'User-Agent': config.sources.secUserAgent,
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: `${BASE}/search/`,
        Origin: BASE,
        Cookie: await this.cookieHeader(dataUrl),
        'X-CSRFToken': this.csrfToken || '',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: body.toString(),
    });
    await this.ingestSetCookie(dataUrl, res);
    if (!res.ok) throw new Error(`Senate eFD search failed: ${res.status}`);
    const json = (await res.json()) as { data?: string[][]; aaData?: string[][] };
    return json.data || json.aaData || [];
  }
}

function splitSetCookie(raw: string | null): string[] {
  if (!raw) return [];
  // fetch joins multiple Set-Cookie headers with comma, which collides with
  // the `expires` attribute. This is a "good enough" splitter.
  return raw.split(/,(?=\s*\w+=)/);
}

function parseRow(row: string[]): SenateRow | null {
  if (!row || row.length < 5) return null;
  const firstName = stripHtml(row[0]);
  const lastName = stripHtml(row[1]);
  const fullName = stripHtml(row[2]);
  const reportType = stripHtml(row[3]);
  const reportHtml = row[4];
  const filingDate = stripHtml(row[5] ?? '');

  const linkMatch = reportHtml.match(/<a[^>]+href=['"]([^'"]+)['"][^>]*>([^<]*)<\/a>/i);
  const href = linkMatch ? linkMatch[1] : '';
  const reportUrl = href.startsWith('http') ? href : `${BASE}${href}`;
  const reportTitle = linkMatch ? linkMatch[2].trim() : reportType;

  // Party and state are usually embedded in the fullName like "Smith, John (R-CA)".
  // First/last columns are clean.
  const psMatch = fullName.match(/\(([A-Z])-([A-Z]{2})\)/);
  const party = psMatch ? psMatch[1] : null;
  const state = psMatch ? psMatch[2] : null;

  return {
    firstName,
    lastName,
    fullName,
    party,
    state,
    reportType,
    reportLink: reportHtml,
    reportUrl,
    reportTitle,
    filingDate,
  };
}

function stripHtml(s: string): string {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function parseSenateDate(s: string): Date | null {
  if (!s) return null;
  // Senate dates render as MM/DD/YYYY in the table; the API also accepts ISO.
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}

export async function fetchAndIngest(daysBack = 30): Promise<{
  filingsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('senate_ptr');
  let filingsSeen = 0;
  let filingsNew = 0;

  try {
    const toDate = new Date();
    const fromDate = new Date(toDate.getTime() - daysBack * 86_400_000);
    const client = new SenateClient();

    log.info(
      { from: isoDate(fromDate), to: isoDate(toDate) },
      'Searching Senate eFD for PTRs',
    );
    const rows = await client.searchFilings(isoDate(fromDate), isoDate(toDate));
    filingsSeen = rows.length;
    log.info({ rows: rows.length }, 'Senate eFD returned rows');

    for (const raw of rows) {
      const row = parseRow(raw);
      if (!row || !row.reportUrl) continue;

      // Use URL path as the stable source_filing_id
      let source: FilingSource = 'senate_ptr';
      if (row.reportType.toLowerCase().includes('annual')) source = 'senate_annual';
      const sourceFilingId = row.reportUrl.replace(BASE, '');

      const existing = await findFilingBySourceId(source, sourceFilingId);
      if (existing) continue;

      try {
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

        await upsertFiling({
          source,
          source_filing_id: sourceFilingId,
          person_id: person.id,
          filed_at: parseSenateDate(row.filingDate),
          document_url: row.reportUrl,
          raw_metadata: row as any,
        });
        filingsNew++;
        log.info({ person: fullName, source, sourceFilingId }, 'Registered Senate filing');
      } catch (err: any) {
        log.error({ err: err.message, row }, 'Failed to register Senate row');
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: filingsSeen,
      filings_new: filingsNew,
      trades_inserted: 0,
    });
    log.info({ filingsSeen, filingsNew }, 'Senate eFD sync complete');
    return { filingsSeen, filingsNew, tradesInserted: 0 };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  const days = process.argv[2] ? Number(process.argv[2]) : 30;
  fetchAndIngest(days)
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'Senate PTR fetch failed');
      process.exit(1);
    });
}
