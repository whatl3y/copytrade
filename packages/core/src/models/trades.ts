import { db } from '../database/database';
import { Trade, NewTrade } from '../database/types';

/**
 * Compute the midpoint of a disclosed amount range. Returns null if neither
 * bound is known. If only one bound is known, returns that bound.
 */
export function computeAmountEstimate(
  min: number | string | null | undefined,
  max: number | string | null | undefined,
  exact?: number | string | null,
): string | null {
  if (exact != null) return String(exact);
  const lo = min != null ? Number(min) : null;
  const hi = max != null ? Number(max) : null;
  if (lo != null && hi != null) return ((lo + hi) / 2).toFixed(2);
  if (lo != null) return lo.toFixed(2);
  if (hi != null) return hi.toFixed(2);
  return null;
}

export async function insertTradeIfNew(trade: NewTrade): Promise<Trade | null> {
  // Auto-fill amount_estimate if caller didn't
  if (trade.amount_estimate == null) {
    trade.amount_estimate = computeAmountEstimate(
      trade.amount_min as any,
      trade.amount_max as any,
      trade.amount_exact as any,
    );
  }

  const result = await db
    .insertInto('trades')
    .values(trade)
    .onConflict((oc) => oc.columns(['source', 'source_trade_id']).doNothing())
    .returningAll()
    .executeTakeFirst();

  return result ?? null;
}

export interface ListTradesParams {
  personId?: number;
  ticker?: string;
  source?: string;
  since?: Date;
  limit?: number;
  offset?: number;
  orderBy?: 'transaction_date' | 'disclosure_date' | 'amount_estimate';
  orderDir?: 'asc' | 'desc';
}

export async function listTrades(params: ListTradesParams = {}): Promise<{
  rows: Trade[];
  total: number;
}> {
  const orderBy = params.orderBy || 'transaction_date';
  const orderDir = params.orderDir || 'desc';
  const limit = Math.min(params.limit || 50, 500);
  const offset = params.offset || 0;

  let base = db.selectFrom('trades');
  if (params.personId != null) base = base.where('person_id', '=', params.personId);
  if (params.ticker) base = base.where('ticker', '=', params.ticker.toUpperCase());
  if (params.source) base = base.where('source', '=', params.source as any);
  if (params.since) base = base.where('transaction_date', '>=', params.since);

  const [rows, count] = await Promise.all([
    base
      .selectAll()
      .orderBy(orderBy, orderDir)
      .orderBy('id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute(),
    base
      .select(({ fn }) => [fn.countAll<number>().as('total')])
      .executeTakeFirstOrThrow(),
  ]);

  return { rows, total: Number((count as any).total) };
}

/** Recent-trades-per-person rollup, used by /api/trades/recent feed. */
export async function listRecentTradesWithPerson(limit = 50): Promise<
  Array<
    Trade & {
      person_full_name: string;
      person_type: string;
      person_slug: string;
    }
  >
> {
  const rows = await db
    .selectFrom('trades')
    .innerJoin('people', 'people.id', 'trades.person_id')
    .select([
      'trades.id',
      'trades.person_id',
      'trades.filing_id',
      'trades.source',
      'trades.source_trade_id',
      'trades.ticker',
      'trades.asset_name',
      'trades.asset_type',
      'trades.transaction_type',
      'trades.transaction_date',
      'trades.disclosure_date',
      'trades.amount_min',
      'trades.amount_max',
      'trades.amount_estimate',
      'trades.shares',
      'trades.price_per_share',
      'trades.amount_exact',
      'trades.option_strike',
      'trades.option_expiry',
      'trades.option_type',
      'trades.owner',
      'trades.comment',
      'trades.raw_data',
      'trades.created_at',
      'trades.updated_at',
      'people.full_name as person_full_name',
      'people.person_type as person_type',
      'people.slug as person_slug',
    ])
    .orderBy('trades.disclosure_date', 'desc')
    .orderBy('trades.transaction_date', 'desc')
    .orderBy('trades.id', 'desc')
    .limit(Math.min(limit, 500))
    .execute();

  return rows as any;
}
