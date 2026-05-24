/**
 * One-shot: run every source sequentially. Useful for manual backfills.
 *   pnpm fetch:all
 */
import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { log } from '@copytrade/core';
import * as secForm4 from './sources/secForm4';
import * as housePtr from './sources/housePtr';
import * as senatePtr from './sources/senatePtr';
import * as courtListener from './sources/courtListener';

(async function main() {
  try {
    log.info('Running all source ingesters');
    const results: Record<string, unknown> = {};
    for (const [name, mod] of [
      ['sec_form4', secForm4],
      ['house_ptr', housePtr],
      ['senate_ptr', senatePtr],
      ['courtlistener', courtListener],
    ] as const) {
      try {
        log.info({ source: name }, `Running ${name}`);
        results[name] = await mod.fetchAndIngest();
      } catch (err: any) {
        log.error({ source: name, err: err.message }, `${name} failed`);
        results[name] = { error: err.message };
      }
    }
    log.info({ results }, 'All source ingesters complete');
    process.exit(0);
  } catch (err) {
    log.error(err, 'Fatal error in workers/index.ts');
    process.exit(1);
  }
})();
