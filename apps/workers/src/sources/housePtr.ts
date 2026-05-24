/**
 * US House Clerk PTR ingester.
 *
 * The Clerk publishes a daily-rebuilt ZIP at:
 *   https://disclosures-clerk.house.gov/public_disc/financial-pdfs/<YEAR>FD.zip
 *
 * It contains <YEAR>FD.xml — an index of every filing for the year. PTRs
 * have FilingType == 'P'. The PDFs themselves live at:
 *   https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/<YEAR>/<DocID>.pdf
 *
 * This ingester registers each PTR as a `filings` row (and creates the
 * underlying `people` record) but does NOT yet parse the PDF body to extract
 * individual trade rows — that requires a PDF-text + LLM pipeline which is
 * tracked as future work (see README "parsing difficulty" table).
 *
 * Trade extraction will set filings.processed_at + populate trades. For now
 * filings stay in the pending state so the UI surfaces them.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import {
  log,
  upsertPerson,
  upsertFiling,
  findFilingBySourceId,
  startSyncRun,
  completeSyncRun,
  failSyncRun,
  type NewPerson,
} from '@copytrade/core';
import { fetchBuffer } from '../libs/http';

const xml = new XMLParser({
  ignoreAttributes: false,
  textNodeName: '#text',
  parseAttributeValue: false,
  trimValues: true,
});

interface FilingRow {
  Prefix: string;
  Last: string;
  First: string;
  Suffix: string;
  FilingType: string;
  StateDst: string;
  Year: string;
  FilingDate: string;
  DocID: string;
}

function asArray<T>(x: T | T[] | undefined): T[] {
  if (x == null) return [];
  return Array.isArray(x) ? x : [x];
}

function parseFilingDate(s: string): Date | null {
  if (!s) return null;
  // MM/DD/YYYY in House XML
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) {
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
}

/**
 * The House FD bulk feed includes filings from staff, designees, candidates,
 * spouses, and so on — thousands of people who are not the Representatives we
 * care about. We restrict ingest to **PTRs** for now (the only filing type
 * relevant to "who's trading what right now"). Annual disclosures can be
 * layered in later as enrichment for already-known representatives.
 */
function bucketFilingType(ft: string): 'house_ptr' | null {
  return (ft || '').toUpperCase() === 'P' ? 'house_ptr' : null;
}

export async function fetchAndIngest(year?: number): Promise<{
  filingsSeen: number;
  filingsNew: number;
  tradesInserted: number;
}> {
  const targetYear = year ?? new Date().getFullYear();
  const zipUrl = `https://disclosures-clerk.house.gov/public_disc/financial-pdfs/${targetYear}FD.zip`;
  const run = await startSyncRun('house_ptr');
  let filingsSeen = 0;
  let filingsNew = 0;

  try {
    log.info({ year: targetYear, url: zipUrl }, 'Fetching House Clerk FD bulk ZIP');
    const buf = await fetchBuffer(zipUrl);
    const zip = new AdmZip(buf);
    const xmlEntry = zip.getEntries().find((e) => e.entryName.endsWith('.xml'));
    if (!xmlEntry) throw new Error('Bulk ZIP contained no XML file');

    const parsed = xml.parse(xmlEntry.getData().toString('utf8'));
    const rows = asArray<FilingRow>(parsed?.FinancialDisclosure?.Member);
    log.info({ year: targetYear, rows: rows.length }, 'Parsed House Clerk FD index');
    filingsSeen = rows.length;

    for (const row of rows) {
      const sourceType = bucketFilingType(row.FilingType);
      if (!sourceType) continue;
      if (!row.DocID) continue;

      const docId = String(row.DocID);
      const sourceFilingId = `${row.Year || targetYear}:${docId}`;

      const existing = await findFilingBySourceId(sourceType, sourceFilingId);
      if (existing) continue;

      try {
        const fullName = [row.Prefix, row.First, row.Last, row.Suffix]
          .filter((s) => s && s.trim())
          .join(' ')
          .trim();

        // StateDst is "<STATE><DISTRICT>" e.g. "CA12" or just "CA" for senators
        // (which shouldn't appear in this feed). Strip out a 2-letter state.
        const state =
          row.StateDst && row.StateDst.length >= 2 ? row.StateDst.slice(0, 2) : null;
        const district = row.StateDst && row.StateDst.length > 2 ? row.StateDst : null;

        const filingDate = parseFilingDate(row.FilingDate);

        const pdfPath =
          sourceType === 'house_ptr'
            ? `ptr-pdfs/${row.Year || targetYear}/${docId}.pdf`
            : `financial-pdfs/${row.Year || targetYear}/${docId}.pdf`;
        const documentUrl = `https://disclosures-clerk.house.gov/public_disc/${pdfPath}`;

        const personValues: NewPerson = {
          slug: '',
          person_type: 'house_representative',
          full_name: fullName,
          first_name: row.First || null,
          last_name: row.Last || null,
          suffix: row.Suffix || null,
          party: null,
          state,
          district,
          chamber: 'house',
          court: null,
          cik: null,
          issuer_cik: null,
          issuer_ticker: null,
          issuer_name: null,
          insider_title: null,
          is_director: null,
          is_officer: null,
          is_ten_percent_owner: null,
          title: 'U.S. Representative',
          photo_url: null,
          official_url: `https://disclosures-clerk.house.gov/FinancialDisclosure`,
          estimated_pnl_usd: null,
          win_rate: null,
        };
        const person = await upsertPerson(personValues, ['full_name', 'chamber']);

        await upsertFiling({
          source: sourceType,
          source_filing_id: sourceFilingId,
          person_id: person.id,
          filed_at: filingDate,
          document_url: documentUrl,
          raw_metadata: row as any,
        });
        filingsNew++;
        log.info(
          { person: fullName, sourceFilingId, docUrl: documentUrl },
          `Registered ${sourceType}`,
        );
      } catch (err: any) {
        log.error(
          { docId: row.DocID, err: err.message },
          'Failed to register House FD row',
        );
      }
    }

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: filingsSeen,
      filings_new: filingsNew,
      trades_inserted: 0,
    });
    log.info({ filingsSeen, filingsNew }, 'House Clerk FD sync complete');
    return { filingsSeen, filingsNew, tradesInserted: 0 };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  const yearArg = process.argv[2] ? Number(process.argv[2]) : undefined;
  fetchAndIngest(yearArg)
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'House PTR fetch failed');
      process.exit(1);
    });
}
