import { Express, Request, Response, RequestHandler } from 'express';
import * as health from './health';
import * as people from './people';
import * as trades from './trades';
import * as stats from './stats';

export interface IRoute {
  method?: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  middleware?: RequestHandler[];
  handler: (req: Request, res: Response) => Promise<unknown> | unknown;
}

export default function bindRoutes(app: Express): void {
  const allRoutes = [health, people, trades, stats];
  for (const routes of allRoutes) {
    for (const route of Object.values(routes) as IRoute[]) {
      const middleware: RequestHandler[] = [...(route.middleware || []), wrap(route.handler)];
      app[route.method || 'get'](route.path, ...middleware);
    }
  }
}

function wrap(
  handler: (req: Request, res: Response) => Promise<unknown> | unknown,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res)).catch(next);
  };
}
