import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { Queue } from 'node-resque';
import { log, createRedisClient, resqueFactory, config } from '@copytrade/core';

(async function resqueScheduler() {
  const redis = createRedisClient(config.redis.url);

  const { scheduler } = resqueFactory({ connection: { redis } });
  await scheduler();
  log.info('Scheduler started');

  const queue = new Queue({ connection: { redis } });
  queue.on('error', (err) => {
    log.error({ err: err.message }, 'Resque queue error (non-fatal)');
  });
  await queue.connect();

  // Enqueue initial run of every source so the workers start ingesting
  // immediately on first boot. Each ingest worker re-enqueues itself on its
  // configured interval, so the scheduler only needs to seed once.
  await queue.enqueue(config.resque.secForm4, 'runSecForm4Ingest', [{}] as any);
  await queue.enqueue(config.resque.secForm4, 'runSecSchedule13Ingest', [{}] as any);
  await queue.enqueue(config.resque.housePtr, 'runHousePtrIngest', [{}] as any);
  await queue.enqueue(config.resque.senatePtr, 'runSenatePtrIngest', [{}] as any);
  await queue.enqueue(config.resque.senatePtr, 'runSenateStockWatcherImport', [{}] as any);
  await queue.enqueue(config.resque.courtListener, 'runCourtListenerIngest', [{}] as any);
  await queue.enqueue(config.resque.courtListener, 'runWhiteHouseExecIngest', [{}] as any);
  await queue.enqueue(config.resque.courtListener, 'runFedReserveBanksIngest', [{}] as any);
  log.info('Enqueued initial run for all source ingesters');
})().catch((err) => {
  log.error(err, 'Fatal error in resque scheduler');
  process.exit(1);
});
