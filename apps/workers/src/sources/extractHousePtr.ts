/**
 * Downloads House PTR PDFs and extracts individual trade rows via the
 * heuristic parser in libs/housePtrPdfParser.ts.
 *
 * Operates on `filings` rows where source='house_ptr' AND processed_at IS NULL.
 * Per-trade rows are inserted into `trades`. After all trades for a person
 * land, their denormalized stats (trades_30d/90d/total, volume, etc) are
 * refreshed.
 *
 * The parser is heuristic-only at this point. PDFs the parser can't extract
 * trades from (handwritten scans, unusual layouts, password-protected, etc)
 * are marked `processed_at` with a `processing_error` so the worker doesn't
 * loop on them — they remain available for a future LLM-based extractor.
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import {
  log,
  db,
  findPersonById,
  insertTradeIfNew,
  markFilingProcessed,
  refreshPersonStats,
  startSyncRun,
  completeSyncRun,
  failSyncRun,
  type Filing,
  type NewTrade,
} from '@copytrade/core';
import { plainFetch } from '../libs/http';
import {
  parseHousePtrBuffer,
  mapAssetTypeCode,
  type ParsedHouseTrade,
} from '../libs/housePtrPdfParser';

async function fetchPdf(url: string): Promise<Buffer | null> {
  const res = await plainFetch(url);
  if (!res.ok) return null;
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  // A House Clerk 404 returns a 1245-byte HTML page rather than 404 status;
  // skip anything that doesn't smell like a real PDF.
  if (buf.length < 5000 || !buf.toString('utf8', 0, 5).startsWith('%PDF-')) {
    return null;
  }
  return buf;
}

function tradeFromParsed(
  personId: number,
  filing: Filing,
  index: number,
  parsed: ParsedHouseTrade,
): NewTrade {
  // amount_estimate (midpoint) is computed automatically by insertTradeIfNew.
  return {
    person_id: personId,
    filing_id: filing.id,
    source: 'house_ptr',
    source_trade_id: `${filing.source_filing_id}:${index}`,
    ticker: parsed.ticker,
    asset_name: parsed.assetName.slice(0, 500),
    asset_type: mapAssetTypeCode(parsed.assetTypeCode) as any,
    transaction_type: parsed.transactionType as any,
    transaction_date: parsed.transactionDate,
    disclosure_date: filing.filed_at ?? parsed.notificationDate ?? null,
    amount_min: parsed.amountMin.toFixed(2),
    amount_max: parsed.amountMax.toFixed(2),
    amount_estimate: null, // computed by insertTradeIfNew
    shares: null,
    price_per_share: null,
    amount_exact: null,
    option_strike: null,
    option_expiry: null,
    option_type: null,
    owner: parsed.owner,
    comment: null,
    raw_data: parsed as any,
  };
}

async function processOne(filing: Filing): Promise<number> {
  if (!filing.document_url || !filing.person_id) {
    await markFilingProcessed(filing.id, 0, 'missing document_url or person_id');
    return 0;
  }
  const person = await findPersonById(filing.person_id);
  if (!person) {
    await markFilingProcessed(filing.id, 0, 'person not found');
    return 0;
  }

  const buf = await fetchPdf(filing.document_url);
  if (!buf) {
    await markFilingProcessed(filing.id, 0, 'pdf unavailable or invalid');
    return 0;
  }

  let parsed: Awaited<ReturnType<typeof parseHousePtrBuffer>>;
  try {
    parsed = await parseHousePtrBuffer(buf);
  } catch (err: any) {
    await markFilingProcessed(filing.id, 0, `parse error: ${err.message}`);
    return 0;
  }

  let inserted = 0;
  for (let i = 0; i < parsed.transactions.length; i++) {
    const newTrade = tradeFromParsed(person.id, filing, i, parsed.transactions[i]);
    try {
      const row = await insertTradeIfNew(newTrade);
      if (row) inserted++;
    } catch (err: any) {
      log.error(
        { filingId: filing.id, idx: i, err: err.message },
        'Failed to insert PTR trade',
      );
    }
  }

  await markFilingProcessed(
    filing.id,
    inserted,
    parsed.transactions.length === 0 ? 'parser found 0 trades' : undefined,
  );
  if (inserted > 0) {
    try {
      await refreshPersonStats(person.id);
    } catch (err: any) {
      log.error({ personId: person.id, err: err.message }, 'Failed to refresh stats');
    }
  }
  return inserted;
}

export async function extractPendingHousePtrs(limit?: number, concurrency = 3): Promise<{
  filingsAttempted: number;
  filingsExtracted: number;
  tradesInserted: number;
  filingsWithZeroTrades: number;
}> {
  const run = await startSyncRun('house_ptr');
  let filingsAttempted = 0;
  let filingsExtracted = 0;
  let tradesInserted = 0;
  let filingsWithZeroTrades = 0;

  try {
    let q = db
      .selectFrom('filings')
      .selectAll()
      .where('source', '=', 'house_ptr')
      .where('processed_at', 'is', null)
      .orderBy('filed_at', 'desc');
    if (limit) q = q.limit(limit);
    const pending = await q.execute();
    log.info({ pending: pending.length, concurrency }, 'Starting PTR PDF extraction');

    // Simple bounded-concurrency processor — fan out `concurrency` workers
    // pulling from the shared queue. Polite to House Clerk (~3 in flight).
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < pending.length) {
        const filing = pending[cursor++];
        filingsAttempted++;
        try {
          const count = await processOne(filing);
          tradesInserted += count;
          if (count > 0) {
            filingsExtracted++;
            log.info(
              { id: filing.id, sourceFilingId: filing.source_filing_id, count },
              `Extracted ${count} trades`,
            );
          } else {
            filingsWithZeroTrades++;
          }
        } catch (err: any) {
          log.error(
            { id: filing.id, err: err.message },
            'Failed to process PTR (recoverable)',
          );
        }
      }
    });
    await Promise.all(workers);

    await completeSyncRun(run.id, {
      status: 'success',
      filings_seen: filingsAttempted,
      filings_new: filingsExtracted,
      trades_inserted: tradesInserted,
    });
    log.info(
      { filingsAttempted, filingsExtracted, tradesInserted, filingsWithZeroTrades },
      'PTR extraction complete',
    );
    return { filingsAttempted, filingsExtracted, tradesInserted, filingsWithZeroTrades };
  } catch (err: any) {
    await failSyncRun(run.id, err.message);
    throw err;
  }
}

if (require.main === module) {
  const limit = process.argv[2] ? Number(process.argv[2]) : undefined;
  extractPendingHousePtrs(limit)
    .then(() => process.exit(0))
    .catch((err) => {
      log.error(err, 'House PTR extraction failed');
      process.exit(1);
    });
}
