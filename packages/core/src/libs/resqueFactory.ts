import { MultiWorker, Scheduler, ConnectionOptions, Jobs } from 'node-resque';
import log from '../logger';

export default function resqueFactory({
  connection,
  jobs,
  queues,
  maxTaskProcessors,
}: {
  connection: ConnectionOptions;
  jobs?: Jobs;
  queues?: string[];
  maxTaskProcessors?: number;
}) {
  return {
    async worker() {
      if (!jobs) throw new Error('no jobs defined');

      const multiWorker = new MultiWorker(
        {
          connection,
          queues,
          minTaskProcessors: 1,
          maxTaskProcessors:
            maxTaskProcessors || Number(process.env.RESQUE_MAX_TASK_PROCESSORS) || 2,
          checkTimeout: 1000,
          maxEventLoopDelay: 10,
        },
        jobs,
      );

      multiWorker.start();

      multiWorker.on('start', (workerId) => log.debug(`worker[${workerId}] started`));
      multiWorker.on('end', (workerId) => log.debug(`worker[${workerId}] ended`));
      multiWorker.on('job', (workerId, queue, job) =>
        log.info(`worker[${workerId}] working ${queue} ${printObject(job)}`),
      );
      multiWorker.on('success', (workerId, queue, job, result) =>
        log.info(`worker[${workerId}] success ${queue} ${printObject(job)} >> ${printObject(result)}`),
      );
      multiWorker.on('failure', (workerId, queue, job, failure) =>
        log.error(`worker[${workerId}] failure ${queue} ${printObject(job)} >> ${printObject(failure)}`),
      );
      multiWorker.on('error', (workerId, queue, job, error) =>
        log.error(`worker[${workerId}] error ${queue} ${printObject(job)} >> ${printObject(error)}`),
      );

      return multiWorker;
    },

    async scheduler() {
      const scheduler = new Scheduler({ connection });
      await scheduler.connect();
      scheduler.start();
      scheduler.on('start', () => log.debug('scheduler started'));
      scheduler.on('end', () => log.info('scheduler ended'));
      scheduler.on('leader', () => log.info('scheduler became leader'));
      scheduler.on('error', (err) => log.error(`scheduler error >> ${printObject(err)}`));
      scheduler.on('transferredJob', (timestamp, job) =>
        log.info(`scheduler enqueuing job ${timestamp} >> ${printObject(job)}`),
      );
      return scheduler;
    },
  };
}

function printObject(obj: any): string {
  if (!obj) return 'N/A';
  if (obj instanceof Error) return obj.stack || obj.message;
  if ({}.toString.call(obj) === '[object Object]') return JSON.stringify(obj);
  return obj.toString();
}
