import { db } from '../database/database';
import { SyncRun, NewSyncRun, SyncRunUpdate, FilingSource, SyncRunStatus } from '../database/types';

export async function startSyncRun(source: FilingSource): Promise<SyncRun> {
  return db
    .insertInto('sync_runs')
    .values({ source } as NewSyncRun)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function completeSyncRun(
  id: number,
  patch: SyncRunUpdate & { status: SyncRunStatus },
): Promise<void> {
  await db
    .updateTable('sync_runs')
    .set({ ...patch, completed_at: new Date() })
    .where('id', '=', id)
    .execute();
}

export async function failSyncRun(id: number, errorMessage: string): Promise<void> {
  await completeSyncRun(id, { status: 'failed', error_message: errorMessage });
}

export async function listRecentSyncRuns(limit = 50): Promise<SyncRun[]> {
  return db
    .selectFrom('sync_runs')
    .selectAll()
    .orderBy('started_at', 'desc')
    .limit(limit)
    .execute();
}
