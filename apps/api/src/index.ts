import dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { log } from '@copytrade/core';
import createWebServer from './webServer';

(async function main() {
  createWebServer();
})().catch((err) => {
  log.error(err, 'Fatal startup error');
  process.exit(1);
});
