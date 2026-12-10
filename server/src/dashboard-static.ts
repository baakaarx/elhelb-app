import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import express, { type Express } from 'express';

/**
 * Serve the built manager dashboard, and nothing else.
 *
 * This lives in one place because it was two: `server/src/index.ts` mounts the build for
 * production, and the delivery test would have mounted it again with its own copy of the three
 * lines. Two copies of a file server drift, and the drift is invisible — the test passes against
 * its copy while production serves something else. The function below is the only implementation;
 * both servers call it.
 *
 * Three rules, each of which was a defect found by opening the artifact rather than the source:
 *
 *   - **A missing file is a 404, not the shell.** The SPA fallback used to answer everything, so
 *     `/assets/index-OLD.js` — a bundle a browser still has from before a deploy — came back as
 *     `200 text/html`. The browser handed that to a `<script>` tag, failed to parse it, and the
 *     office saw a white screen with nothing naming the file. A path with an extension is a file
 *     request; a path without one is a route.
 *   - **The shell is never cached.** Hashed assets are immutable and can be cached forever; the
 *     HTML that names them cannot, or a phone keeps the old hash after a deploy.
 *   - **A missing dashboard is said out loud.** If the directory was never built on the server, the
 *     root answers with a sentence that says so instead of a blank page or a stack trace.
 */
export type RecordStaticError = (req: express.Request, error: unknown, status: number) => void;

export function mountDashboardStatic(app: Express, directory: string, recordError?: RecordStaticError): void {
  const index = resolve(directory, 'index.html');
  if (!existsSync(index)) {
    app.get('/', (_req, res) => res.type('html').send(
      '<html lang="ar" dir="rtl"><body><h1>الهلب API</h1>'
      + '<p>لوحة التحكم غير مبنية على هذا السيرفر. نفّذ <code>npm run build</code> ثم أعد تشغيل الخدمة.</p>'
      + '</body></html>',
    ));
    return;
  }
  app.use(express.static(directory, {
    setHeaders(res, path) { if (path.endsWith('.html')) res.setHeader('Cache-Control', 'no-store'); },
  }));
  app.get('/{*path}', (req, res, next) => {
    if (extname(req.path)) { next(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(index);
  });
  app.use((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).type('text/plain').send(`Not found: ${req.path}`);
  });
  /*
   * `sendFile` fails asynchronously and calls `next(error)`; nothing after this mount handles it,
   * so Express's default handler printed a stack trace to stderr and answered 500 with no line in
   * the incident log — the one file the operator reads. A shell that cannot be read is the failure
   * that blanks every browser in the office, and it has to be sayable.
   *
   * Registered here rather than in `index.ts` because the mount knows when it owns the tail of the
   * stack: a deployments that mounts something after the dashboard is not this function's problem.
   */
  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) { next(error); return; }
    recordError?.(req, error, 500);
    console.error(error);
    res.status(500).type('text/plain').send('Server error while reading the dashboard files.');
  });
}
