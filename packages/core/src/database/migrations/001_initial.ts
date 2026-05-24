import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  // ---------------------------------------------------------------------
  // people
  // ---------------------------------------------------------------------
  await db.schema
    .createTable('people')
    .ifNotExists()
    .addColumn('id', 'serial', (col) => col.primaryKey())
    .addColumn('slug', 'varchar(255)', (col) => col.notNull().unique())
    .addColumn('person_type', 'varchar(50)', (col) => col.notNull())
    .addColumn('full_name', 'varchar(512)', (col) => col.notNull())
    .addColumn('first_name', 'varchar(255)')
    .addColumn('last_name', 'varchar(255)')
    .addColumn('suffix', 'varchar(50)')
    .addColumn('party', 'varchar(10)')
    .addColumn('state', 'varchar(10)')
    .addColumn('district', 'varchar(20)')
    .addColumn('chamber', 'varchar(20)')
    .addColumn('court', 'varchar(255)')
    .addColumn('cik', 'varchar(20)')
    .addColumn('issuer_cik', 'varchar(20)')
    .addColumn('issuer_ticker', 'varchar(20)')
    .addColumn('issuer_name', 'varchar(512)')
    .addColumn('insider_title', 'varchar(255)')
    .addColumn('is_director', 'boolean')
    .addColumn('is_officer', 'boolean')
    .addColumn('is_ten_percent_owner', 'boolean')
    .addColumn('title', 'varchar(255)')
    .addColumn('photo_url', 'text')
    .addColumn('official_url', 'text')
    .addColumn('total_trades', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('trades_30d', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('trades_90d', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('trades_365d', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('total_volume_usd', 'numeric(20, 2)', (col) => col.notNull().defaultTo(0))
    .addColumn('volume_30d_usd', 'numeric(20, 2)', (col) => col.notNull().defaultTo(0))
    .addColumn('volume_90d_usd', 'numeric(20, 2)', (col) => col.notNull().defaultTo(0))
    .addColumn('estimated_pnl_usd', 'numeric(20, 2)')
    .addColumn('win_rate', 'numeric(5, 4)')
    .addColumn('distinct_tickers', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('last_trade_date', 'timestamptz')
    .addColumn('last_disclosure_date', 'timestamptz')
    .addColumn('stats_refreshed_at', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .execute();

  await db.schema
    .createIndex('idx_people_person_type')
    .ifNotExists()
    .on('people')
    .column('person_type')
    .execute();

  await db.schema
    .createIndex('idx_people_cik')
    .ifNotExists()
    .on('people')
    .column('cik')
    .execute();

  await db.schema
    .createIndex('idx_people_last_trade_date')
    .ifNotExists()
    .on('people')
    .column('last_trade_date')
    .execute();

  await db.schema
    .createIndex('idx_people_total_volume_usd')
    .ifNotExists()
    .on('people')
    .column('total_volume_usd')
    .execute();

  // Trigram index on full_name for fast ILIKE search
  await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`.execute(db);
  await sql`
    CREATE INDEX IF NOT EXISTS idx_people_full_name_trgm
    ON people USING gin (full_name gin_trgm_ops)
  `.execute(db);

  // ---------------------------------------------------------------------
  // filings
  // ---------------------------------------------------------------------
  await db.schema
    .createTable('filings')
    .ifNotExists()
    .addColumn('id', 'serial', (col) => col.primaryKey())
    .addColumn('source', 'varchar(50)', (col) => col.notNull())
    .addColumn('source_filing_id', 'varchar(255)', (col) => col.notNull())
    .addColumn('person_id', 'integer', (col) => col.references('people.id').onDelete('set null'))
    .addColumn('filed_at', 'timestamptz')
    .addColumn('document_url', 'text')
    .addColumn('raw_metadata', 'jsonb')
    .addColumn('processed_at', 'timestamptz')
    .addColumn('processing_error', 'text')
    .addColumn('trades_extracted_count', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .execute();

  await db.schema
    .createIndex('idx_filings_source_filing_id')
    .ifNotExists()
    .unique()
    .on('filings')
    .columns(['source', 'source_filing_id'])
    .execute();

  await db.schema
    .createIndex('idx_filings_person')
    .ifNotExists()
    .on('filings')
    .column('person_id')
    .execute();

  await db.schema
    .createIndex('idx_filings_filed_at')
    .ifNotExists()
    .on('filings')
    .column('filed_at')
    .execute();

  // ---------------------------------------------------------------------
  // trades
  // ---------------------------------------------------------------------
  await db.schema
    .createTable('trades')
    .ifNotExists()
    .addColumn('id', 'serial', (col) => col.primaryKey())
    .addColumn('person_id', 'integer', (col) =>
      col.notNull().references('people.id').onDelete('cascade'),
    )
    .addColumn('filing_id', 'integer', (col) => col.references('filings.id').onDelete('set null'))
    .addColumn('source', 'varchar(50)', (col) => col.notNull())
    .addColumn('source_trade_id', 'varchar(255)', (col) => col.notNull())
    .addColumn('ticker', 'varchar(20)')
    .addColumn('asset_name', 'varchar(512)', (col) => col.notNull())
    .addColumn('asset_type', 'varchar(30)', (col) => col.notNull())
    .addColumn('transaction_type', 'varchar(30)', (col) => col.notNull())
    .addColumn('transaction_date', 'timestamptz', (col) => col.notNull())
    .addColumn('disclosure_date', 'timestamptz')
    .addColumn('amount_min', 'numeric(20, 2)')
    .addColumn('amount_max', 'numeric(20, 2)')
    .addColumn('amount_estimate', 'numeric(20, 2)')
    .addColumn('shares', 'numeric(20, 4)')
    .addColumn('price_per_share', 'numeric(20, 4)')
    .addColumn('amount_exact', 'numeric(20, 2)')
    .addColumn('option_strike', 'numeric(20, 4)')
    .addColumn('option_expiry', 'timestamptz')
    .addColumn('option_type', 'varchar(10)')
    .addColumn('owner', 'varchar(20)', (col) => col.notNull().defaultTo('self'))
    .addColumn('comment', 'text')
    .addColumn('raw_data', 'jsonb')
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addColumn('updated_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .execute();

  await db.schema
    .createIndex('idx_trades_source_trade_id')
    .ifNotExists()
    .unique()
    .on('trades')
    .columns(['source', 'source_trade_id'])
    .execute();

  await db.schema
    .createIndex('idx_trades_person')
    .ifNotExists()
    .on('trades')
    .column('person_id')
    .execute();

  await db.schema
    .createIndex('idx_trades_transaction_date')
    .ifNotExists()
    .on('trades')
    .column('transaction_date')
    .execute();

  await db.schema
    .createIndex('idx_trades_ticker')
    .ifNotExists()
    .on('trades')
    .column('ticker')
    .execute();

  await db.schema
    .createIndex('idx_trades_person_date')
    .ifNotExists()
    .on('trades')
    .columns(['person_id', 'transaction_date'])
    .execute();

  // ---------------------------------------------------------------------
  // sync_runs
  // ---------------------------------------------------------------------
  await db.schema
    .createTable('sync_runs')
    .ifNotExists()
    .addColumn('id', 'serial', (col) => col.primaryKey())
    .addColumn('source', 'varchar(50)', (col) => col.notNull())
    .addColumn('started_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addColumn('completed_at', 'timestamptz')
    .addColumn('status', 'varchar(20)', (col) => col.notNull().defaultTo('running'))
    .addColumn('filings_seen', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('filings_new', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('trades_inserted', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('error_message', 'text')
    .execute();

  await db.schema
    .createIndex('idx_sync_runs_source_started')
    .ifNotExists()
    .on('sync_runs')
    .columns(['source', 'started_at'])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('sync_runs').ifExists().execute();
  await db.schema.dropTable('trades').ifExists().execute();
  await db.schema.dropTable('filings').ifExists().execute();
  await db.schema.dropTable('people').ifExists().execute();
}
