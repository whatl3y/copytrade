import { sql } from 'kysely';
import { db } from '../database/database';
import { Person, NewPerson, PersonUpdate, PersonType } from '../database/types';

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200);
}

export async function findPersonById(id: number): Promise<Person | undefined> {
  return db.selectFrom('people').selectAll().where('id', '=', id).executeTakeFirst();
}

export async function findPersonBySlug(slug: string): Promise<Person | undefined> {
  return db.selectFrom('people').selectAll().where('slug', '=', slug).executeTakeFirst();
}

export async function findPersonByCik(cik: string): Promise<Person | undefined> {
  return db
    .selectFrom('people')
    .selectAll()
    .where('cik', '=', cik.padStart(10, '0'))
    .executeTakeFirst();
}

/**
 * Find or create a person matching the given identifying fields.
 * `match` specifies which columns to match on (typically cik for SEC insiders,
 * full_name + chamber for politicians, etc).
 */
export async function upsertPerson(
  values: NewPerson,
  match: (keyof Person)[],
): Promise<Person> {
  // Try to find existing person
  let query = db.selectFrom('people').selectAll();
  for (const col of match) {
    const v = (values as any)[col];
    if (v == null) continue;
    query = query.where(col as any, '=', v);
  }
  const existing = await query.executeTakeFirst();

  if (existing) {
    // Update fields that are now known and were previously null
    const update: PersonUpdate = {};
    for (const [k, v] of Object.entries(values)) {
      if (v == null) continue;
      if (k === 'id' || k === 'slug' || k === 'created_at') continue;
      if ((existing as any)[k] == null || (existing as any)[k] === '') {
        (update as any)[k] = v;
      }
    }
    if (Object.keys(update).length > 0) {
      update.updated_at = new Date();
      return db
        .updateTable('people')
        .set(update)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    return existing;
  }

  // Create new — ensure slug uniqueness
  const baseSlug = values.slug || slugify(values.full_name);
  let slug = baseSlug;
  let i = 2;
  while (await findPersonBySlug(slug)) {
    slug = `${baseSlug}-${i++}`;
  }

  return db
    .insertInto('people')
    .values({ ...values, slug })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// ---------------------------------------------------------------------------
// Listing API: master tabular view
// ---------------------------------------------------------------------------

export interface ListPeopleParams {
  personType?: PersonType | PersonType[];
  search?: string;
  /** Only people with at least one trade in the last N days */
  activeWithinDays?: number;
  /** Only people who have at least one extracted trade row. Defaults to false. */
  hasTrades?: boolean;
  orderBy?:
    | 'last_trade_date'
    | 'total_trades'
    | 'trades_30d'
    | 'trades_90d'
    | 'total_volume_usd'
    | 'volume_30d_usd'
    | 'full_name';
  orderDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export async function listPeople(params: ListPeopleParams = {}): Promise<{
  rows: Person[];
  total: number;
}> {
  const orderBy = params.orderBy || 'last_trade_date';
  const orderDir = params.orderDir || 'desc';
  const limit = Math.min(params.limit || 50, 500);
  const offset = params.offset || 0;

  let base = db.selectFrom('people');

  if (params.personType) {
    const types = Array.isArray(params.personType) ? params.personType : [params.personType];
    base = base.where('person_type', 'in', types);
  }

  if (params.search && params.search.trim()) {
    base = base.where('full_name', 'ilike', `%${params.search.trim()}%`);
  }

  if (params.activeWithinDays && params.activeWithinDays > 0) {
    const cutoff = new Date(Date.now() - params.activeWithinDays * 86_400_000);
    base = base.where('last_trade_date', '>=', cutoff);
  }

  if (params.hasTrades) {
    base = base.where('total_trades', '>', 0);
  }

  const [rows, count] = await Promise.all([
    base
      .selectAll()
      .orderBy(orderBy, sql.raw(`${orderDir} NULLS LAST`))
      .orderBy('id', 'asc')
      .limit(limit)
      .offset(offset)
      .execute(),
    base
      .select(({ fn }) => [fn.countAll<number>().as('total')])
      .executeTakeFirstOrThrow(),
  ]);

  return { rows, total: Number((count as any).total) };
}

// ---------------------------------------------------------------------------
// Stats refresh — recomputes denormalized columns from the trades table.
// Designed for a single person at a time, called by the workers after ingest.
// ---------------------------------------------------------------------------

export async function refreshPersonStats(personId: number): Promise<void> {
  const now = new Date();
  const d30 = new Date(now.getTime() - 30 * 86_400_000);
  const d90 = new Date(now.getTime() - 90 * 86_400_000);
  const d365 = new Date(now.getTime() - 365 * 86_400_000);

  const result = await db
    .selectFrom('trades')
    .where('person_id', '=', personId)
    .select(({ fn, eb }) => [
      fn.countAll<number>().as('total'),
      fn
        .count<number>(eb.case().when('transaction_date', '>=', d30).then(1).end())
        .as('trades_30d'),
      fn
        .count<number>(eb.case().when('transaction_date', '>=', d90).then(1).end())
        .as('trades_90d'),
      fn
        .count<number>(eb.case().when('transaction_date', '>=', d365).then(1).end())
        .as('trades_365d'),
      fn
        .coalesce(fn.sum<string>('amount_estimate'), sql<string>`0`)
        .as('total_volume'),
      fn
        .coalesce(
          fn.sum<string>(
            eb.case().when('transaction_date', '>=', d30).then(eb.ref('amount_estimate')).end(),
          ),
          sql<string>`0`,
        )
        .as('volume_30d'),
      fn
        .coalesce(
          fn.sum<string>(
            eb.case().when('transaction_date', '>=', d90).then(eb.ref('amount_estimate')).end(),
          ),
          sql<string>`0`,
        )
        .as('volume_90d'),
      fn.count<number>(sql`DISTINCT ticker`).as('distinct_tickers'),
      fn.max<Date>('transaction_date').as('last_trade'),
      fn.max<Date>('disclosure_date').as('last_disclosure'),
    ])
    .executeTakeFirstOrThrow();

  await db
    .updateTable('people')
    .set({
      total_trades: Number(result.total) || 0,
      trades_30d: Number(result.trades_30d) || 0,
      trades_90d: Number(result.trades_90d) || 0,
      trades_365d: Number(result.trades_365d) || 0,
      total_volume_usd: String(result.total_volume ?? '0'),
      volume_30d_usd: String(result.volume_30d ?? '0'),
      volume_90d_usd: String(result.volume_90d ?? '0'),
      distinct_tickers: Number(result.distinct_tickers) || 0,
      last_trade_date: (result.last_trade as Date | null) ?? null,
      last_disclosure_date: (result.last_disclosure as Date | null) ?? null,
      stats_refreshed_at: now,
      updated_at: now,
    })
    .where('id', '=', personId)
    .execute();
}

export async function refreshAllPersonStats(): Promise<number> {
  const people = await db.selectFrom('people').select('id').execute();
  for (const p of people) {
    await refreshPersonStats(p.id);
  }
  return people.length;
}
