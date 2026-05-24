/**
 * Federal Reserve Bank President disclosures.
 *
 * Each of the 12 regional Federal Reserve Banks publishes annual financial
 * disclosure packets for its president on its public website. They are batched
 * (semi-annual or annual) so there's no real-time signal here — these get
 * synced daily and just register the filings + the person.
 *
 * Implemented banks (only the ones with a stable public PDF URL pattern):
 *   - New York Fed (John Williams)
 *
 * Adding another Reserve Bank only takes a few lines (URL prefix + naming
 * convention). The president's annual Form A is a multi-page PDF that
 * documents both holdings and transactions; per-trade extraction is left
 * for a follow-on (the format differs materially from House PTRs and would
 * need its own parser).
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import {
  log,
  upsertPerson,
  upsertFiling,
  findFilingBySourceId,
  markFilingProcessed,
  startSyncRun,
  completeSyncRun,
  failSyncRun,
  type NewPerson,
} from '@copytrade/core';
import { fetchText } from '../libs/http';

interface FedBank {
  name: string;
  presidentName: string;
  presidentTitle: string;
  indexUrl: string;
  /** Regex that matches each disclosure PDF link on the index page. */
  pdfLinkRegex: RegExp;
  /** Function to extract a year from the PDF URL or filename. */
  yearOfPdf: (url: string) => number | null;
}

const BANKS: FedBank[] = [
  {
    name: 'Federal Reserve Bank of New York',
    presidentName: 'John C. Williams',
    presidentTitle: 'President, Federal Reserve Bank of New York',
    indexUrl: 'https://www.newyorkfed.org/aboutthefed/disclosures',
    pdfLinkRegex: /href="([^"]*Williams-Financials-(\d{4})\.pdf)"/gi,
    yearOfPdf: (url: string) => {
      const m = url.match(/Williams-Financials-(\d{4})\.pdf/i);
      return m ? Number(m[1]) : null;
    },
  },
];

/** Resolve a relative or root-relative URL against the page's origin. */
function absoluteUrl(href: string, baseUrl: string): string {
  if (href.startsWith('http')) return href;
  const base = new URL(baseUrl);
  if (href.startsWith('/')) return `${base.origin}${href}`;
  return `${base.origin}/${href}`;
}

async function processBank(bank: FedBank): Promise<{ filingsNew: number }> {
  let filingsNew = 0;
  log.info({ bank: bank.name }, 'Fetching Fed disclosure index');
  const html = await fetchText(bank.indexUrl);

  const links = new Map<string, number | null>(); // url → year
  for (const m of html.matchAll(bank.pdfLinkRegex)) {
    const url = absoluteUrl(m[1], bank.indexUrl);
    if (links.has(url)) continue;
    links.set(url, bank.yearOfPdf(url));
  }
  log.info({ bank: bank.name, pdfs: links.size }, 'Found Fed disclosure PDFs');

  // Upsert the bank president as one person record
  const personValues: NewPerson = {
    slug: '',
    person_type: 'fed_official',
    full_name: bank.presidentName,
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
    title: bank.presidentTitle,
    photo_url: null,
    official_url: bank.indexUrl,
    estimated_pnl_usd: null,
    win_rate: null,
  };
  const person = await upsertPerson(personValues, ['full_name', 'person_type']);

  for (const [url, year] of links) {
    const sourceFilingId = url;
    const existing = await findFilingBySourceId('fed_disclosure', sourceFilingId);
    if (existing?.processed_at) continue;

    const filedAt = year ? new Date(Date.UTC(year, 11, 31)) : null;
    const filing = await upsertFiling({
      source: 'fed_disclosure',
      source_filing_id: sourceFilingId,
      person_id: person.id,
      filed_at: filedAt,
      document_url: url,
      raw_metadata: { bank: bank.name, year } as any,
    });
    if (!existing) filingsNew++;

    // No per-trade extraction yet — the Form A is a different format than
    // House PTRs and would need its own parser. Mark processed so we don't
    // loop on it.
    await markFilingProcessed(
      filing.id,
      0,
      'Fed Form A — no trade extractor yet',
    );
  }

  return { filingsNew };
}

export async function fetchAndIngest(): Promise<{
  banksSeen: number;
  filingsNew: number;
}> {
  const run = await startSyncRun('fed_disclosure');
  let banksSeen = 0;
  let filingsNew = 0;

  try {
    for (const bank of BANKS) {
      banksSeen++;
      try {
        const result = await processBank(bank);
        filingsNew += result.filingsNew;
      } catch (err: any) {
        log.error({ bank: bank.name, err: err.message }, 'Failed to process Fed bank');
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: banksSeen,
      filings_new: filingsNew,
      trades_inserted: 0,
    });
    log.info({ banksSeen, filingsNew }, 'Fed Reserve sync complete');
    return { banksSeen, filingsNew };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  fetchAndIngest()
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'Fed Reserve sync failed');
      process.exit(1);
    });
}
