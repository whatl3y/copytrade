export type PersonType =
  | 'house_representative'
  | 'senator'
  | 'federal_judge'
  | 'supreme_court_justice'
  | 'executive_branch'
  | 'fed_official'
  | 'company_insider'
  | 'institutional_manager'
  | 'foreign_legislator'
  | 'other';

export interface Person {
  id: number;
  slug: string;
  person_type: PersonType;
  full_name: string;
  first_name: string | null;
  last_name: string | null;
  suffix: string | null;
  party: string | null;
  state: string | null;
  district: string | null;
  chamber: string | null;
  court: string | null;
  cik: string | null;
  issuer_cik: string | null;
  issuer_ticker: string | null;
  issuer_name: string | null;
  insider_title: string | null;
  is_director: boolean | null;
  is_officer: boolean | null;
  is_ten_percent_owner: boolean | null;
  title: string | null;
  photo_url: string | null;
  official_url: string | null;
  total_trades: number;
  trades_30d: number;
  trades_90d: number;
  trades_365d: number;
  total_volume_usd: string;
  volume_30d_usd: string;
  volume_90d_usd: string;
  estimated_pnl_usd: string | null;
  win_rate: string | null;
  distinct_tickers: number;
  last_trade_date: string | null;
  last_disclosure_date: string | null;
}

export interface Trade {
  id: number;
  person_id: number;
  filing_id: number | null;
  source: string;
  source_trade_id: string;
  ticker: string | null;
  asset_name: string;
  asset_type: string;
  transaction_type: string;
  transaction_date: string;
  disclosure_date: string | null;
  amount_min: string | null;
  amount_max: string | null;
  amount_estimate: string | null;
  shares: string | null;
  price_per_share: string | null;
  amount_exact: string | null;
  option_strike: string | null;
  option_expiry: string | null;
  option_type: string | null;
  owner: string;
  comment: string | null;
}

export interface RecentTradeRow extends Trade {
  person_full_name: string;
  person_type: PersonType;
  person_slug: string;
}

export interface Filing {
  id: number;
  source: string;
  source_filing_id: string;
  person_id: number | null;
  filed_at: string | null;
  document_url: string | null;
  raw_metadata: unknown;
  processed_at: string | null;
  processing_error: string | null;
  trades_extracted_count: number;
  created_at: string;
}

export interface OverviewStats {
  by_type: Array<{ person_type: PersonType; people: number; trades: number }>;
  total_trades: number;
  total_volume_usd: number;
  last_trade_at: string | null;
  recent_syncs: Array<{
    id: number;
    source: string;
    started_at: string;
    completed_at: string | null;
    status: string;
    filings_seen: number;
    filings_new: number;
    trades_inserted: number;
    error_message: string | null;
  }>;
}

async function apiGet<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GET ${url} failed: ${res.status} ${text}`);
  }
  return res.json();
}

export async function fetchPeople(params: {
  personType?: PersonType[];
  search?: string;
  activeWithinDays?: number;
  /** When false, includes people with zero extracted trades. Defaults to true. */
  hasTrades?: boolean;
  orderBy?: string;
  orderDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}): Promise<{ rows: Person[]; total: number }> {
  const qs = new URLSearchParams();
  if (params.personType?.length) qs.set('person_type', params.personType.join(','));
  if (params.search) qs.set('q', params.search);
  if (params.activeWithinDays) qs.set('active_within_days', String(params.activeWithinDays));
  if (params.hasTrades === false) qs.set('has_trades', '0');
  if (params.orderBy) qs.set('order_by', params.orderBy);
  if (params.orderDir) qs.set('order_dir', params.orderDir);
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  return apiGet(`/api/people?${qs.toString()}`);
}

export async function fetchPerson(
  slug: string,
): Promise<{ person: Person; filings: Filing[] }> {
  return apiGet(`/api/people/${encodeURIComponent(slug)}`);
}

export async function fetchPersonTrades(
  slug: string,
  params: { limit?: number; offset?: number } = {},
): Promise<{ rows: Trade[]; total: number }> {
  const qs = new URLSearchParams();
  if (params.limit) qs.set('limit', String(params.limit));
  if (params.offset) qs.set('offset', String(params.offset));
  return apiGet(`/api/people/${encodeURIComponent(slug)}/trades?${qs.toString()}`);
}

export async function fetchRecentTrades(
  limit = 100,
): Promise<{ rows: RecentTradeRow[]; total: number }> {
  return apiGet(`/api/trades/recent?limit=${limit}`);
}

export async function fetchOverview(): Promise<OverviewStats> {
  return apiGet('/api/stats/overview');
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

export const PERSON_TYPE_LABEL: Record<PersonType, string> = {
  house_representative: 'House Rep',
  senator: 'Senator',
  federal_judge: 'Federal Judge',
  supreme_court_justice: 'SCOTUS Justice',
  executive_branch: 'Executive Branch',
  fed_official: 'Fed Official',
  company_insider: 'Company Insider',
  institutional_manager: '13F Filer',
  foreign_legislator: 'Foreign Legislator',
  other: 'Other',
};

export const PERSON_TYPE_COLOR: Record<PersonType, string> = {
  house_representative: '#3b82f6', // blue
  senator: '#8b5cf6', // violet
  federal_judge: '#06b6d4', // cyan
  supreme_court_justice: '#0891b2',
  executive_branch: '#f59e0b', // amber
  fed_official: '#10b981', // emerald
  company_insider: '#ef4444', // red
  institutional_manager: '#ec4899', // pink
  foreign_legislator: '#64748b', // slate
  other: '#6b7280',
};

export const SOURCE_LABEL: Record<string, string> = {
  sec_form3: 'SEC Form 3',
  sec_form4: 'SEC Form 4',
  sec_form5: 'SEC Form 5',
  sec_13d: 'SEC 13D',
  sec_13g: 'SEC 13G',
  sec_13f: 'SEC 13F',
  house_ptr: 'House PTR',
  house_annual: 'House Annual',
  senate_ptr: 'Senate PTR',
  senate_annual: 'Senate Annual',
  judiciary_disclosure: 'Judicial Disclosure',
  oge_278: 'OGE 278',
  oge_278t: 'OGE 278-T',
  fed_disclosure: 'Fed Disclosure',
};

export function formatUsd(n: number | string | null | undefined): string {
  if (n == null || n === '') return '—';
  const num = typeof n === 'string' ? Number(n) : n;
  if (!Number.isFinite(num) || num === 0) return '—';
  if (Math.abs(num) >= 1_000_000) return `$${(num / 1_000_000).toFixed(1)}M`;
  if (Math.abs(num) >= 1_000) return `$${(num / 1_000).toFixed(1)}k`;
  return `$${num.toFixed(0)}`;
}

export function formatDate(d: string | null | undefined): string {
  if (!d) return '—';
  const date = new Date(d);
  if (isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

export function daysAgo(d: string | null | undefined): string {
  if (!d) return '—';
  const date = new Date(d);
  if (isNaN(date.getTime())) return '—';
  const diff = Math.floor((Date.now() - date.getTime()) / 86_400_000);
  if (diff <= 0) return 'today';
  if (diff === 1) return '1d ago';
  if (diff < 30) return `${diff}d ago`;
  if (diff < 365) return `${Math.floor(diff / 30)}mo ago`;
  return `${Math.floor(diff / 365)}y ago`;
}

export function personSubtitle(p: Person): string {
  switch (p.person_type) {
    case 'house_representative':
      return [p.party, p.district || p.state].filter(Boolean).join(' • ');
    case 'senator':
      return [p.party, p.state].filter(Boolean).join(' • ');
    case 'federal_judge':
    case 'supreme_court_justice':
      return p.court || 'Federal Judiciary';
    case 'company_insider':
      return [p.insider_title, p.issuer_ticker || p.issuer_name].filter(Boolean).join(' • ');
    case 'executive_branch':
    case 'fed_official':
      return p.title || '';
    default:
      return p.title || '';
  }
}
