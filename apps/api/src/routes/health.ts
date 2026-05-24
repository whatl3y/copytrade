import { IRoute } from './index';

export const healthCheck: IRoute = {
  method: 'get',
  path: '/api/health',
  handler: (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  },
};
