import { Queue } from 'node-resque';

export default function BackgroundWorker(queue: Queue) {
  return {
    async enqueue(jobName: string, args: Record<string, any>, queueName: string) {
      await queue.enqueue(queueName, jobName, [args] as any);
    },
    async enqueueIn(
      delayMs: number,
      jobName: string,
      args: Record<string, any>,
      queueName: string,
    ) {
      await queue.enqueueIn(delayMs, queueName, jobName, [args] as any);
    },
  };
}
