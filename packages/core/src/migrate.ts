import path from 'path';
import { promises as fs } from 'fs';
import { Kysely, Migrator, FileMigrationProvider } from 'kysely';
import { db } from './database/database';
import log from './logger';

export async function migrateToLatest(): Promise<void> {
  const migrator = new Migrator({
    db: db as Kysely<any>,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(__dirname, 'database', 'migrations'),
    }),
  });

  const { error, results } = await migrator.migrateToLatest();

  results?.forEach((it) => {
    if (it.status === 'Success') {
      log.info(`Migration "${it.migrationName}" was executed successfully`);
    } else if (it.status === 'Error') {
      log.error(`Failed to execute migration "${it.migrationName}"`);
    }
  });

  if (error) {
    log.error('Failed to migrate');
    log.error(error);
    throw error;
  }

  log.info('Migrations complete');
}

if (require.main === module) {
  migrateToLatest()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
