import { db } from '../database/database';
import { Filing, NewFiling, FilingUpdate, FilingSource } from '../database/types';

export async function findFilingBySourceId(
  source: FilingSource,
  sourceFilingId: string,
): Promise<Filing | undefined> {
  return db
    .selectFrom('filings')
    .selectAll()
    .where('source', '=', source)
    .where('source_filing_id', '=', sourceFilingId)
    .executeTakeFirst();
}

export async function upsertFiling(filing: NewFiling): Promise<Filing> {
  return db
    .insertInto('filings')
    .values(filing)
    .onConflict((oc) =>
      oc.columns(['source', 'source_filing_id']).doUpdateSet({
        person_id: filing.person_id,
        filed_at: filing.filed_at,
        document_url: filing.document_url,
        raw_metadata: filing.raw_metadata,
      }),
    )
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function markFilingProcessed(
  id: number,
  tradesExtracted: number,
  error?: string,
): Promise<void> {
  const update: FilingUpdate = {
    processed_at: new Date(),
    trades_extracted_count: tradesExtracted,
    processing_error: error ?? null,
  };
  await db.updateTable('filings').set(update).where('id', '=', id).execute();
}

export async function listFilingsForPerson(personId: number, limit = 100): Promise<Filing[]> {
  return db
    .selectFrom('filings')
    .selectAll()
    .where('person_id', '=', personId)
    .orderBy('filed_at', 'desc')
    .limit(limit)
    .execute();
}
