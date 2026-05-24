import {
  listPeople,
  findPersonBySlug,
  findPersonById,
  listFilingsForPerson,
  PersonType,
} from '@copytrade/core';
import { IRoute } from './index';

const ALL_PERSON_TYPES: PersonType[] = [
  'house_representative',
  'senator',
  'federal_judge',
  'supreme_court_justice',
  'executive_branch',
  'fed_official',
  'company_insider',
  'institutional_manager',
  'foreign_legislator',
  'other',
];

function parsePersonTypes(raw: string | undefined): PersonType[] | undefined {
  if (!raw) return undefined;
  const types = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is PersonType => (ALL_PERSON_TYPES as string[]).includes(s));
  return types.length ? types : undefined;
}

export const list: IRoute = {
  method: 'get',
  path: '/api/people',
  handler: async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    // `has_trades` defaults to TRUE so the master view doesn't surface every
    // filer whose trades haven't been extracted yet. Pass `has_trades=0` to
    // include people with zero trades (useful for QA).
    const hasTrades =
      q.has_trades === '0' || q.has_trades === 'false' ? false : true;

    const result = await listPeople({
      personType: parsePersonTypes(q.person_type),
      search: q.q,
      activeWithinDays: q.active_within_days ? Number(q.active_within_days) : undefined,
      hasTrades,
      orderBy: (q.order_by as any) || 'last_trade_date',
      orderDir: (q.order_dir as any) || 'desc',
      limit: q.limit ? Math.min(Number(q.limit), 500) : 100,
      offset: q.offset ? Number(q.offset) : 0,
    });
    res.json(result);
  },
};

export const getOne: IRoute = {
  method: 'get',
  path: '/api/people/:slugOrId',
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
    const filings = await listFilingsForPerson(person.id, 50);
    res.json({ person, filings });
  },
};
