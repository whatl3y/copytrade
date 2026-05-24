import {
  listTrades,
  listRecentTradesWithPerson,
  findPersonBySlug,
  findPersonById,
} from '@copytrade/core';
import { IRoute } from './index';

export const list: IRoute = {
  method: 'get',
  path: '/api/trades',
  handler: async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const result = await listTrades({
      personId: q.person_id ? Number(q.person_id) : undefined,
      ticker: q.ticker,
      source: q.source,
      since: q.since ? new Date(q.since) : undefined,
      limit: q.limit ? Math.min(Number(q.limit), 500) : 100,
      offset: q.offset ? Number(q.offset) : 0,
      orderBy: (q.order_by as any) || 'transaction_date',
      orderDir: (q.order_dir as any) || 'desc',
    });
    res.json(result);
  },
};

export const recent: IRoute = {
  method: 'get',
  path: '/api/trades/recent',
  handler: async (req, res) => {
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 500) : 100;
    const rows = await listRecentTradesWithPerson(limit);
    res.json({ rows, total: rows.length });
  },
};

export const tradesForPerson: IRoute = {
  method: 'get',
  path: '/api/people/:slugOrId/trades',
  handler: async (req, res) => {
    const slugOrId = String(req.params.slugOrId);
    const asNumber = Number(slugOrId);
    const person = Number.isFinite(asNumber)
      ? await findPersonById(asNumber)
      : await findPersonBySlug(slugOrId);
    if (!person) {
      res.status(404).json({ error: 'Person not found' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const result = await listTrades({
      personId: person.id,
      ticker: q.ticker,
      source: q.source,
      since: q.since ? new Date(q.since) : undefined,
      limit: q.limit ? Math.min(Number(q.limit), 500) : 200,
      offset: q.offset ? Number(q.offset) : 0,
      orderBy: (q.order_by as any) || 'transaction_date',
      orderDir: (q.order_dir as any) || 'desc',
    });
    res.json(result);
  },
};
