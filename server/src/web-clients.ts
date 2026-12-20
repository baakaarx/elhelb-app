import { resolve } from 'node:path';
import type { Express } from 'express';
import { mountDashboardStatic } from './dashboard-static.js';
import { mountEngineerWebClient } from './engineer-web.js';
import type { RecordStaticError } from './dashboard-static.js';
import type { RecordShellError } from './engineer-web.js';

/**
 * The two web clients, mounted in the one order that works.
 *
 * Order is load-bearing and it is not obvious. `mountDashboardStatic` ends with a catch-all: a
 * request that matched no file and no route is answered `404`. Anything mounted *after* it is dead
 * — the catch-all answers first. Mounting the dashboard before the engineer therefore produces a
 * server where every `/app/…` request is a 404 and the engineer's app never loads, and the person
 * who discovers it is an engineer on a phone.
 *
 * That happened while writing the delivery test for this file's two mounts: the test mounted the
 * dashboard first, and the engineer bundle 404'd while the production server served it fine. The
 * ordering rule existed only as the order of two lines in `index.ts`, with a comment that did not
 * say it was a rule. It is a rule, so it lives in one function that both servers call: engineer
 * first, then the dashboard's catch-all last.
 */
export function mountWebClients(
  app: Express,
  options: { dashboard: string; engineer: string; recordError?: RecordStaticError & RecordShellError },
): void {
  const dashboard = resolve(options.dashboard);
  const engineer = resolve(options.engineer);
  mountEngineerWebClient(app, engineer, options.recordError);
  mountDashboardStatic(app, dashboard, options.recordError);
}
