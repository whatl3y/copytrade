import { db, listRecentSyncRuns } from '@copytrade/core';
import { IRoute } from './index';

/**
 * Top-of-page summary: total people/trades by type + most recent sync runs.
 * Powers the dashboard header on the master view.
 */
export const overview: IRoute = {
  method: 'get',
  path: '/api/stats/overview',
  handler: async (_req, res) => {
    const [byType, totals, latest, syncs] = await Promise.all([
      db
        .selectFrom('people')
        .select(({ fn }) => [
          'person_type',
          fn.countAll<number>().as('count'),
          fn.sum<string>('total_trades').as('trades'),
        ])
        .groupBy('person_type')
        .execute(),
      db
        .selectFrom('trades')
        .select(({ fn }) => [
          fn.countAll<number>().as('total_trades'),
          fn.sum<string>('amount_estimate').as('total_volume'),
        ])
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('trades')
        .select(({ fn }) => [fn.max<Date>('transaction_date').as('last_trade')])
        .executeTakeFirstOrThrow(),
      listRecentSyncRuns(10),
    ]);

    res.json({
      by_type: byType.map((r) => ({
        person_type: r.person_type,
        people: Number((r as any).count),
        trades: Number((r as any).trades) || 0,
      })),
      total_trades: Number((totals as any).total_trades) || 0,
      total_volume_usd: Number((totals as any).total_volume) || 0,
      last_trade_at: latest.last_trade,
      recent_syncs: syncs,
    });
  },
};
