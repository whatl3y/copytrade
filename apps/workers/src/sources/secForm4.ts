/**
 * SEC EDGAR Form 4 ingester.
 *
 * Reads the EDGAR atom feed for newly-accepted Form 4 filings, then fetches
 * each filing's structured XML and extracts every transaction row.
 *
 * Feed:    https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=4&output=atom
 * Spec:    https://www.sec.gov/info/edgar/ownershipxmltechspec-v3_d.pdf
 *
 * Latency: 30–120 seconds after EDGAR acceptance.
 * Rate:    capped at ~9 req/s in libs/http.ts (SEC ceiling is 10 req/s).
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { XMLParser } from 'fast-xml-parser';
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
import { secFetch } from '../libs/http';

const FEED_URL =
  'https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=4&owner=include&count=100&output=atom';

interface FeedEntry {
  accession: string;
  filingHref: string;
  filerName: string;
  cik: string;
  updated: string;
}

// SEC atom feeds + ownership XMLs both exceed the default 1000-entity ceiling;
// raise the limit since both inputs are SEC-served and trusted.
const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: false,
} as any);
(xml as any).options.processEntities = { enabled: true, maxTotalExpansions: 1_000_000 };

function asArray<T>(x: T | T[] | undefined): T[] {
  if (x == null) return [];
  return Array.isArray(x) ? x : [x];
}

function parseAtomFeed(body: string): FeedEntry[] {
  const parsed = xml.parse(body);
  const feed = parsed?.feed;
  if (!feed) return [];
  const entries = asArray<any>(feed.entry);

  return entries
    .map<FeedEntry | null>((e) => {
      const title: string = e?.title || '';
      // Title format: "4 - <Filer Name> (CIK)"
      const m = title.match(/^4\s*-\s*(.+?)\s*\((\d+)\)/);
      const filerName = m ? m[1].trim() : title.replace(/^4\s*-\s*/, '').trim();
      const cik = m ? m[2] : '';

      const links = asArray<any>(e?.link);
      const filingLink = links.find((l) => l?.['@_type'] === 'text/html');
      const filingHref: string = filingLink?.['@_href'] || links[0]?.['@_href'] || '';

      // Extract accession number from the link, format e.g.
      // https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=...&type=4&dateb=&owner=include&count=40
      // …or the index URL: /Archives/edgar/data/<cik>/<accession-no-dashes>/0001234567-23-001234-index.htm
      const accessionMatch = filingHref.match(/(\d{10}-\d{2}-\d{6})/);
      const accession = accessionMatch ? accessionMatch[1] : '';

      const updated: string = e?.updated || e?.published || '';

      if (!accession || !cik) return null;
      return { accession, filingHref, filerName, cik, updated };
    })
    .filter((x): x is FeedEntry => !!x);
}

function accessionPaths(accession: string): { dir: string; index: string } {
  const noDashes = accession.replace(/-/g, '');
  return {
    dir: `https://www.sec.gov/Archives/edgar/data`,
    index: `${noDashes}`,
  };
}

/**
 * Fetch the filing-index JSON and locate the primary ownership XML file
 * (always named like `wf-form4_<...>.xml` or `wk-form4_...xml` or just `form4.xml`).
 */
async function discoverForm4Xml(cik: string, accession: string): Promise<string | null> {
  const { dir, index } = accessionPaths(accession);
  const indexJsonUrl = `${dir}/${Number(cik)}/${index}/index.json`;
  const res = await secFetch(indexJsonUrl);
  if (!res.ok) return null;
  const json = (await res.json()) as { directory?: { item?: Array<{ name: string }> } };
  const items = json?.directory?.item ?? [];

  // Prefer files starting with "wf-form4", "wk-form4", "form4" — fall back to any .xml
  const ranked = items
    .map((it) => it.name)
    .filter((n) => n.toLowerCase().endsWith('.xml'))
    .sort((a, b) => {
      const score = (n: string) => {
        const lower = n.toLowerCase();
        if (lower.includes('form4')) return 0;
        if (lower.startsWith('wf-') || lower.startsWith('wk-')) return 1;
        return 2;
      };
      return score(a) - score(b);
    });

  if (ranked.length === 0) return null;
  return `${dir}/${Number(cik)}/${index}/${ranked[0]}`;
}

interface ParsedTransaction {
  ticker: string | null;
  issuerName: string;
  issuerCik: string;
  reportingName: string;
  reportingCik: string;
  isDirector: boolean;
  isOfficer: boolean;
  isTenPercentOwner: boolean;
  officerTitle: string | null;
  transactionDate: string;
  transactionCode: string;
  securityTitle: string;
  shares: number | null;
  pricePerShare: number | null;
  acquiredDisposedFlag: string | null;
  isDerivative: boolean;
  optionStrike: number | null;
  optionExpiry: string | null;
  optionType: string | null;
}

function parseOwnershipXml(body: string): ParsedTransaction[] {
  const parsed = xml.parse(body);
  const doc = parsed?.ownershipDocument;
  if (!doc) return [];

  const issuer = doc.issuer || {};
  const issuerName = String(issuer.issuerName ?? '').trim();
  const issuerCik = String(issuer.issuerCik ?? '').padStart(10, '0');
  const issuerTicker = (issuer.issuerTradingSymbol ? String(issuer.issuerTradingSymbol) : '')
    .trim()
    .toUpperCase() || null;

  const reportingOwner = asArray<any>(doc.reportingOwner)[0] || {};
  const ownerId = reportingOwner.reportingOwnerId || {};
  const ownerRel = reportingOwner.reportingOwnerRelationship || {};
  const reportingName = String(ownerId.rptOwnerName ?? '').trim();
  const reportingCik = String(ownerId.rptOwnerCik ?? '').padStart(10, '0');
  const isDirector = String(ownerRel.isDirector ?? '0') === '1';
  const isOfficer = String(ownerRel.isOfficer ?? '0') === '1';
  const isTenPercentOwner = String(ownerRel.isTenPercentOwner ?? '0') === '1';
  const officerTitle = ownerRel.officerTitle ? String(ownerRel.officerTitle).trim() : null;

  const trans: ParsedTransaction[] = [];

  // Non-derivative (common stock) transactions
  const nonDeriv = doc.nonDerivativeTable?.nonDerivativeTransaction;
  for (const t of asArray<any>(nonDeriv)) {
    const v = extractTransactionFields(t);
    if (!v.transactionDate) continue;
    trans.push({
      ticker: issuerTicker,
      issuerName,
      issuerCik,
      reportingName,
      reportingCik,
      isDirector,
      isOfficer,
      isTenPercentOwner,
      officerTitle,
      transactionDate: v.transactionDate,
      transactionCode: v.transactionCode,
      securityTitle: v.securityTitle,
      shares: v.shares,
      pricePerShare: v.pricePerShare,
      acquiredDisposedFlag: v.acquiredDisposedFlag,
      isDerivative: false,
      optionStrike: null,
      optionExpiry: null,
      optionType: null,
    });
  }

  // Derivative (options/warrants) transactions
  const deriv = doc.derivativeTable?.derivativeTransaction;
  for (const t of asArray<any>(deriv)) {
    const v = extractTransactionFields(t);
    if (!v.transactionDate) continue;
    const strikeVal = pickValue(t.conversionOrExercisePrice);
    const expiry = pickValue(t.expirationDate);
    const titleLower = (v.securityTitle || '').toLowerCase();
    const optionType =
      titleLower.includes('put') ? 'put'
        : titleLower.includes('call') || titleLower.includes('option') ? 'call'
        : null;
    trans.push({
      ticker: issuerTicker,
      issuerName,
      issuerCik,
      reportingName,
      reportingCik,
      isDirector,
      isOfficer,
      isTenPercentOwner,
      officerTitle,
      transactionDate: v.transactionDate,
      transactionCode: v.transactionCode,
      securityTitle: v.securityTitle,
      shares: v.shares,
      pricePerShare: v.pricePerShare,
      acquiredDisposedFlag: v.acquiredDisposedFlag,
      isDerivative: true,
      optionStrike: strikeVal != null ? Number(strikeVal) : null,
      optionExpiry: expiry ? String(expiry) : null,
      optionType,
    });
  }

  return trans;
}

function pickValue(node: any): string | number | null {
  if (node == null) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  // ownership XML often nests as { value: '123' } or { value: '123', footnoteId: ... }
  if (node.value != null) return node.value;
  if (node['#text'] != null) return node['#text'];
  return null;
}

function extractTransactionFields(t: any): {
  transactionDate: string;
  transactionCode: string;
  securityTitle: string;
  shares: number | null;
  pricePerShare: number | null;
  acquiredDisposedFlag: string | null;
} {
  const transactionDate = String(pickValue(t.transactionDate) ?? '').slice(0, 10);
  const coding = t.transactionCoding || {};
  const transactionCode = String(coding.transactionCode ?? '').trim();
  const securityTitle = String(pickValue(t.securityTitle) ?? '').trim();
  const amounts = t.transactionAmounts || {};
  const sharesRaw = pickValue(amounts.transactionShares);
  const priceRaw = pickValue(amounts.transactionPricePerShare);
  const adFlag = String(pickValue(amounts.transactionAcquiredDisposedCode) ?? '').trim();
  const shares = sharesRaw != null ? Number(sharesRaw) : null;
  const pricePerShare = priceRaw != null ? Number(priceRaw) : null;

  return {
    transactionDate,
    transactionCode,
    securityTitle,
    shares: Number.isFinite(shares as number) ? shares : null,
    pricePerShare: Number.isFinite(pricePerShare as number) ? pricePerShare : null,
    acquiredDisposedFlag: adFlag || null,
  };
}

/**
 * Map an SEC Form 4 transaction code to our internal transaction_type.
 * See: https://www.sec.gov/about/forms/form4.pdf
 */
function mapTransactionType(code: string, acquiredDisposed: string | null): string {
  switch (code) {
    case 'P':
      return 'buy';
    case 'S':
      return 'sell';
    case 'A':
    case 'M':
    case 'X':
      return acquiredDisposed === 'A' ? 'option_exercise' : 'sell';
    case 'F':
    case 'D':
      return 'sell'; // disposition (e.g. tax withholding)
    case 'G':
      return 'gift';
    case 'C':
      return 'exchange';
    default:
      return acquiredDisposed === 'D' ? 'sell' : acquiredDisposed === 'A' ? 'buy' : 'other';
  }
}

function nameParts(full: string): { first: string | null; last: string | null; suffix: string | null } {
  // Form 4 names are usually "LAST FIRST MIDDLE" or "LAST, FIRST MIDDLE"
  const clean = full.replace(/\s+/g, ' ').trim();
  const suffixMatch = clean.match(/\b(JR|SR|II|III|IV|MR|MRS|DR)\.?$/i);
  const suffix = suffixMatch ? suffixMatch[1] : null;
  const withoutSuffix = suffix ? clean.slice(0, -suffix.length).trim().replace(/,$/, '') : clean;
  const parts = withoutSuffix.includes(',')
    ? withoutSuffix.split(',').map((p) => p.trim())
    : withoutSuffix.split(' ').filter(Boolean);
  if (parts.length === 0) return { first: null, last: null, suffix };
  // "LAST, FIRST" → last=parts[0], first=parts[1]
  if (withoutSuffix.includes(',')) {
    return { first: parts[1] || null, last: parts[0] || null, suffix };
  }
  return { first: parts[0] || null, last: parts[parts.length - 1] || null, suffix };
}

export async function fetchAndIngest(): Promise<{
  filingsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const run = await startSyncRun('sec_form4');
  let filingsSeen = 0;
  let filingsNew = 0;
  let tradesInserted = 0;

  try {
    log.info({ url: FEED_URL }, 'Fetching SEC Form 4 atom feed');
    const feedRes = await secFetch(FEED_URL);
    if (!feedRes.ok) {
      throw new Error(`SEC feed responded ${feedRes.status}`);
    }
    const feedBody = await feedRes.text();
    const entries = parseAtomFeed(feedBody);
    filingsSeen = entries.length;

    log.info({ entries: entries.length }, 'Parsed SEC Form 4 atom feed');
    const touchedPersonIds = new Set<number>();

    for (const entry of entries) {
      const existing = await findFilingBySourceId('sec_form4', entry.accession);
      if (existing?.processed_at) continue;

      try {
        const xmlUrl = await discoverForm4Xml(entry.cik, entry.accession);
        if (!xmlUrl) {
          log.warn({ accession: entry.accession }, 'No Form 4 XML found in filing index');
          continue;
        }

        const xmlRes = await secFetch(xmlUrl);
        if (!xmlRes.ok) {
          log.warn(
            { accession: entry.accession, status: xmlRes.status },
            'Failed to fetch ownership XML',
          );
          continue;
        }
        const xmlBody = await xmlRes.text();
        const transactions = parseOwnershipXml(xmlBody);
        if (transactions.length === 0) {
          log.info({ accession: entry.accession }, 'No transactions in filing');
          continue;
        }

        const t0 = transactions[0];
        const { first, last, suffix } = nameParts(t0.reportingName || entry.filerName);
        const personValues: NewPerson = {
          slug: '', // upsertPerson will fill
          person_type: 'company_insider',
          full_name: t0.reportingName || entry.filerName,
          first_name: first,
          last_name: last,
          suffix,
          party: null,
          state: null,
          district: null,
          chamber: null,
          court: null,
          cik: t0.reportingCik || null,
          issuer_cik: t0.issuerCik || null,
          issuer_ticker: t0.ticker,
          issuer_name: t0.issuerName,
          insider_title: t0.officerTitle,
          is_director: t0.isDirector,
          is_officer: t0.isOfficer,
          is_ten_percent_owner: t0.isTenPercentOwner,
          title: [t0.officerTitle, t0.isDirector ? 'Director' : null].filter(Boolean).join(' • '),
          photo_url: null,
          official_url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${t0.reportingCik}&type=4`,
          estimated_pnl_usd: null,
          win_rate: null,
        };
        const person = await upsertPerson(personValues, ['cik']);

        const filing = await upsertFiling({
          source: 'sec_form4',
          source_filing_id: entry.accession,
          person_id: person.id,
          filed_at: entry.updated ? new Date(entry.updated) : null,
          document_url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${entry.cik}&type=4&dateb=&owner=include&count=40&action=getcompany`,
          raw_metadata: { atomEntry: entry },
        });
        if (!existing) filingsNew++;

        let extracted = 0;
        for (let i = 0; i < transactions.length; i++) {
          const t = transactions[i];
          const transactionType = mapTransactionType(t.transactionCode, t.acquiredDisposedFlag);
          const amountExact =
            t.shares != null && t.pricePerShare != null ? t.shares * t.pricePerShare : null;

          const trade: NewTrade = {
            person_id: person.id,
            filing_id: filing.id,
            source: 'sec_form4',
            source_trade_id: `${entry.accession}:${i}`,
            ticker: t.ticker,
            asset_name: t.securityTitle || t.issuerName,
            asset_type: t.isDerivative ? 'option' : 'stock',
            transaction_type: transactionType as any,
            transaction_date: new Date(t.transactionDate),
            disclosure_date: entry.updated ? new Date(entry.updated) : null,
            amount_min: null,
            amount_max: null,
            amount_estimate: amountExact != null ? amountExact.toFixed(2) : null,
            shares: t.shares != null ? t.shares.toFixed(4) : null,
            price_per_share: t.pricePerShare != null ? t.pricePerShare.toFixed(4) : null,
            amount_exact: amountExact != null ? amountExact.toFixed(2) : null,
            option_strike: t.optionStrike != null ? t.optionStrike.toFixed(4) : null,
            option_expiry: t.optionExpiry ? new Date(t.optionExpiry) : null,
            option_type: t.optionType,
            owner: 'self',
            comment: null,
            raw_data: t as any,
          };
          const inserted = await insertTradeIfNew(trade);
          if (inserted) extracted++;
        }

        tradesInserted += extracted;
        touchedPersonIds.add(person.id);
        await markFilingProcessed(filing.id, extracted);
        log.info(
          { accession: entry.accession, person: person.full_name, extracted },
          'Processed SEC Form 4',
        );
      } catch (err: any) {
        log.error(
          { accession: entry.accession, err: err.message },
          'Failed to process SEC Form 4',
        );
      }
    }

    for (const id of touchedPersonIds) {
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
    log.info({ filingsSeen, filingsNew, tradesInserted }, 'SEC Form 4 sync complete');
    return { filingsSeen, filingsNew, tradesInserted };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  fetchAndIngest()
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'SEC Form 4 fetch failed');
      process.exit(1);
    });
}
