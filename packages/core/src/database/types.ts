import { Generated, Insertable, Selectable, Updateable } from 'kysely';

type Timestamp = Date;
type Json = unknown;

// ---------------------------------------------------------------------------
// people — canonical record for any disclosure-required individual.
// One person can have many trades + filings across multiple sources.
// ---------------------------------------------------------------------------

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

export interface PeopleTable {
  id: Generated<number>;

  /** machine-friendly slug for URLs (e.g. 'nancy-pelosi') */
  slug: string;

  person_type: PersonType;

  full_name: string;
  first_name: string | null;
  last_name: string | null;
  suffix: string | null;

  /** politician-only */
  party: string | null;        // 'D' | 'R' | 'I' | etc.
  state: string | null;        // 'CA', 'NY', ...
  district: string | null;     // 'CA-12'
  chamber: string | null;      // 'house' | 'senate'

  /** judges */
  court: string | null;

  /** company insiders */
  cik: string | null;          // CIK of the reporting person (10-digit, zero-padded)
  issuer_cik: string | null;   // CIK of the primary issuer they're an insider of
  issuer_ticker: string | null;
  issuer_name: string | null;
  insider_title: string | null;
  is_director: boolean | null;
  is_officer: boolean | null;
  is_ten_percent_owner: boolean | null;

  /** Generic title shown in the UI alongside the name */
  title: string | null;

  photo_url: string | null;
  official_url: string | null;

  // -------- denormalized stats (refreshed by RefreshPersonStatsWorker) --------
  total_trades: Generated<number>;
  trades_30d: Generated<number>;
  trades_90d: Generated<number>;
  trades_365d: Generated<number>;

  /** Sum of disclosed-volume midpoints across all trades, USD */
  total_volume_usd: Generated<string>;          // numeric → string
  volume_30d_usd: Generated<string>;
  volume_90d_usd: Generated<string>;

  /** Best-effort P&L estimate. Null when source data is insufficient (PTR ranges). */
  estimated_pnl_usd: string | null;
  /** 0..1 — fraction of buy trades whose ticker is up since the trade date */
  win_rate: string | null;

  distinct_tickers: Generated<number>;
  last_trade_date: Timestamp | null;
  last_disclosure_date: Timestamp | null;
  stats_refreshed_at: Timestamp | null;

  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export type Person = Selectable<PeopleTable>;
export type NewPerson = Insertable<PeopleTable>;
export type PersonUpdate = Updateable<PeopleTable>;

// ---------------------------------------------------------------------------
// filings — one row per source filing we've ingested.
// Used for idempotency and for displaying "this trade is from filing X".
// ---------------------------------------------------------------------------

export type FilingSource =
  | 'sec_form3'
  | 'sec_form4'
  | 'sec_form5'
  | 'sec_13d'
  | 'sec_13g'
  | 'sec_13f'
  | 'house_ptr'
  | 'house_annual'
  | 'senate_ptr'
  | 'senate_annual'
  | 'judiciary_disclosure'
  | 'oge_278'
  | 'oge_278t'
  | 'fed_disclosure';

export interface FilingsTable {
  id: Generated<number>;

  source: FilingSource;

  /** Globally-unique-per-source identifier. SEC: accession number. House: DocID. */
  source_filing_id: string;

  person_id: number | null;

  filed_at: Timestamp | null;

  document_url: string | null;
  raw_metadata: Json | null;

  processed_at: Timestamp | null;
  processing_error: string | null;
  trades_extracted_count: Generated<number>;

  created_at: Generated<Timestamp>;
}

export type Filing = Selectable<FilingsTable>;
export type NewFiling = Insertable<FilingsTable>;
export type FilingUpdate = Updateable<FilingsTable>;

// ---------------------------------------------------------------------------
// trades — single transaction row.
// ---------------------------------------------------------------------------

export type TransactionType =
  | 'buy'
  | 'sell'
  | 'sell_partial'
  | 'exchange'
  | 'gift'
  | 'grant'
  | 'option_exercise'
  | 'other';

export type AssetType =
  | 'stock'
  | 'option'
  | 'bond'
  | 'mutual_fund'
  | 'etf'
  | 'crypto'
  | 'futures'
  | 'other';

export type TradeOwner = 'self' | 'spouse' | 'joint' | 'dependent' | 'trust';

export interface TradesTable {
  id: Generated<number>;

  person_id: number;
  filing_id: number | null;

  source: FilingSource;
  /** stable per-source key to dedup: e.g. SEC <accession>:<row_index>, House <docid>:<row_index> */
  source_trade_id: string;

  ticker: string | null;
  asset_name: string;
  asset_type: AssetType;

  transaction_type: TransactionType;
  transaction_date: Timestamp;
  disclosure_date: Timestamp | null;

  /** Disclosure-range bounds (USD), used by congressional PTRs */
  amount_min: string | null;     // numeric → string
  amount_max: string | null;
  /** Midpoint, computed on insert for fast sorting/aggregation */
  amount_estimate: string | null;

  /** Exact values when available (SEC Form 4) */
  shares: string | null;
  price_per_share: string | null;
  amount_exact: string | null;

  /** Option contracts */
  option_strike: string | null;
  option_expiry: Timestamp | null;
  option_type: string | null;     // 'call' | 'put'

  owner: TradeOwner;
  comment: string | null;

  raw_data: Json | null;

  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export type Trade = Selectable<TradesTable>;
export type NewTrade = Insertable<TradesTable>;
export type TradeUpdate = Updateable<TradesTable>;

// ---------------------------------------------------------------------------
// sync_runs — one row per scrape execution for ops visibility.
// ---------------------------------------------------------------------------

export type SyncRunStatus = 'running' | 'success' | 'partial' | 'failed';

export interface SyncRunsTable {
  id: Generated<number>;

  source: FilingSource;
  started_at: Generated<Timestamp>;
  completed_at: Timestamp | null;
  status: Generated<SyncRunStatus>;

  filings_seen: Generated<number>;
  filings_new: Generated<number>;
  trades_inserted: Generated<number>;
  error_message: string | null;
}

export type SyncRun = Selectable<SyncRunsTable>;
export type NewSyncRun = Insertable<SyncRunsTable>;
export type SyncRunUpdate = Updateable<SyncRunsTable>;

// ---------------------------------------------------------------------------
// Database root
// ---------------------------------------------------------------------------

export interface Database {
  people: PeopleTable;
  filings: FilingsTable;
  trades: TradesTable;
  sync_runs: SyncRunsTable;
}
