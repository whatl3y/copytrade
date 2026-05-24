import path from 'path';
import express from 'express';
import cors from 'cors';
import { log } from '@copytrade/core';
import bindRoutes from './routes';
import config from './config';

export default function createWebServer(): void {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use(
    cors({
      origin: config.server.corsOrigins,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  bindRoutes(app);

  // Optionally serve the React build (single-origin deploys)
  const staticDir = process.env.SERVE_STATIC;
  if (staticDir) {
    const resolved = path.resolve(staticDir);
    log.info(`Serving static files from ${resolved}`);
    app.use(express.static(resolved));
    app.get('/{*splat}', (req, res) => {
      if (/\.\w+$/.test(req.path)) return res.sendStatus(404);
      res.sendFile(path.join(resolved, 'index.html'));
    });
  }

  app.listen(config.server.port, () => log.info(`API listening on *:${config.server.port}`));
}
