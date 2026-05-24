/**
 * Resque job definitions that wrap each source's `fetchAndIngest` call so the
 * scheduler can re-enqueue them on a recurring interval.
 */
import { Queue } from 'node-resque';
import { BackgroundWorker, log, config } from '@copytrade/core';
import * as secForm4 from '../sources/secForm4';
import * as secSchedule13 from '../sources/secSchedule13';
import * as housePtr from '../sources/housePtr';
import * as extractHousePtr from '../sources/extractHousePtr';
import * as senatePtr from '../sources/senatePtr';
import * as senateStockWatcher from '../sources/senateStockWatcher';
import * as courtListener from '../sources/courtListener';
import * as scotusSync from '../sources/scotusSync';
import * as whiteHouseExec from '../sources/whiteHouseExec';
import * as fedReserveBanks from '../sources/fedReserveBanks';

export default function IngestWorkers({ queue }: { queue: Queue }) {
  const worker = BackgroundWorker(queue);

  return {
    runSecForm4Ingest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 3, retryDelay: 60_000 } },
      perform: async () => {
        try {
          await secForm4.fetchAndIngest();
        } finally {
          await worker.enqueueIn(
            config.sources.fetchSecForm4IntervalMs,
            'runSecForm4Ingest',
            {},
            config.resque.secForm4,
          );
        }
      },
    },

    runSecSchedule13Ingest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 3, retryDelay: 5 * 60_000 } },
      perform: async () => {
        try {
          // 13D/G filings have a 5-business-day deadline so a 1-hour sweep
          // is plenty of freshness. We re-use the SEC queue + same rate
          // limiter.
          await secSchedule13.fetchAndIngest(500, 7);
        } catch (err: any) {
          log.error({ err: err.message }, 'SEC 13D/G ingest failed');
        } finally {
          await worker.enqueueIn(
            60 * 60_000,
            'runSecSchedule13Ingest',
            {},
            config.resque.secForm4,
          );
        }
      },
    },

    runHousePtrIngest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 3, retryDelay: 5 * 60_000 } },
      perform: async () => {
        try {
          // Step 1: refresh the filings index from the daily ZIP
          await housePtr.fetchAndIngest();
          // Step 2: extract trade rows from any newly-discovered PTR PDFs.
          // Run inline so freshness is end-to-end per scheduled tick.
          await extractHousePtr.extractPendingHousePtrs();
        } catch (err: any) {
          log.error({ err: err.message }, 'House PTR ingest+extract failed');
        } finally {
          await worker.enqueueIn(
            config.sources.fetchHousePtrIntervalMs,
            'runHousePtrIngest',
            {},
            config.resque.housePtr,
          );
        }
      },
    },

    /** Standalone extractor — useful for backfills via resque. */
    extractHousePtrPdfs: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 2, retryDelay: 5 * 60_000 } },
      perform: async ({ limit }: { limit?: number } = {}) => {
        await extractHousePtr.extractPendingHousePtrs(limit);
      },
    },

    runSenatePtrIngest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 3, retryDelay: 5 * 60_000 } },
      perform: async () => {
        try {
          await senatePtr.fetchAndIngest();
        } catch (err: any) {
          log.error({ err: err.message }, 'Senate PTR ingest failed');
        } finally {
          await worker.enqueueIn(
            config.sources.fetchSenatePtrIntervalMs,
            'runSenatePtrIngest',
            {},
            config.resque.senatePtr,
          );
        }
      },
    },

    runCourtListenerIngest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 3, retryDelay: 30 * 60_000 } },
      perform: async () => {
        try {
          await courtListener.fetchAndIngest();
          // SCOTUS justices live in the same data source — keep their list
          // current alongside the broader judge sync.
          await scotusSync.fetchAndIngest();
        } finally {
          await worker.enqueueIn(
            config.sources.fetchCourtListenerIntervalMs,
            'runCourtListenerIngest',
            {},
            config.resque.courtListener,
          );
        }
      },
    },

    runSenateStockWatcherImport: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 2, retryDelay: 30 * 60_000 } },
      perform: async () => {
        // Community-maintained dump only covers up through ~2021. Run rarely
        // (every 24h is plenty) — the live eFD scraper handles freshness when
        // Senate eFD is back up.
        try {
          await senateStockWatcher.fetchAndIngest();
        } catch (err: any) {
          log.error({ err: err.message }, 'Senate Stock Watcher import failed');
        } finally {
          await worker.enqueueIn(
            24 * 60 * 60_000,
            'runSenateStockWatcherImport',
            {},
            config.resque.senatePtr,
          );
        }
      },
    },

    runWhiteHouseExecIngest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 2, retryDelay: 30 * 60_000 } },
      perform: async () => {
        try {
          await whiteHouseExec.fetchAndIngest();
        } catch (err: any) {
          log.error({ err: err.message }, 'White House exec ingest failed');
        } finally {
          await worker.enqueueIn(
            24 * 60 * 60_000,
            'runWhiteHouseExecIngest',
            {},
            config.resque.courtListener,
          );
        }
      },
    },

    runFedReserveBanksIngest: {
      plugins: ['Retry'],
      pluginOptions: { retry: { retryLimit: 2, retryDelay: 30 * 60_000 } },
      perform: async () => {
        try {
          await fedReserveBanks.fetchAndIngest();
        } catch (err: any) {
          log.error({ err: err.message }, 'Fed Reserve Banks ingest failed');
        } finally {
          await worker.enqueueIn(
            24 * 60 * 60_000,
            'runFedReserveBanksIngest',
            {},
            config.resque.courtListener,
          );
        }
      },
    },
  };
}
