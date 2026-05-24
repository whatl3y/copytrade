import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { Queue, MultiWorker } from 'node-resque';
import { log, createRedisClient, resqueFactory, config } from '@copytrade/core';
import IngestWorkers from './workers/IngestWorkers';

(async function resqueWorker() {
  const redis = createRedisClient(config.redis.url);

  const queue = new Queue({ connection: { redis } });
  queue.on('error', (err) => {
    log.error({ err: err.message }, 'Resque queue error (non-fatal)');
  });
  await queue.connect();

  const jobs = { ...IngestWorkers({ queue }) };

  const tiers = config.resque.getTiers();
  const tierProcessors = {
    high: Number(process.env.RESQUE_HIGH_PROCESSORS) || 4,
    medium: Number(process.env.RESQUE_MEDIUM_PROCESSORS) || 2,
    low: Number(process.env.RESQUE_LOW_PROCESSORS) || 1,
  };

  const workers: MultiWorker[] = [];
  for (const [tier, queues] of Object.entries(tiers) as [keyof typeof tiers, string[]][]) {
    const { worker } = resqueFactory({
      connection: { redis },
      jobs,
      queues,
      maxTaskProcessors: tierProcessors[tier],
    });
    const multi = await worker();
    workers.push(multi);
    log.info(
      `Worker tier=${tier} processors=${tierProcessors[tier]} queues=${queues.join(',')}`,
    );
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  async function shutdown() {
    log.info('Shutting down workers');
    await Promise.all(workers.map((w) => w.end()));
    await queue.end();
    process.exit();
  }
})().catch((err) => {
  log.error(err, 'Fatal error in resque worker');
  process.exit(1);
});
