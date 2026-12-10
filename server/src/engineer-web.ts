import { existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import { contentSecurityPolicy } from './csp.js';

const unavailable = (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(404).type('html').send(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" /><title>مهندس الميدان · الهلب</title></head>
    <body><main><h1>موقع المهندسين غير جاهز على هذا السيرفر</h1><p>أعد البناء باستخدام <code>npm run build</code> ثم أعد تشغيل الخدمة.</p>
    <p><a href="/">لوحة متابعة الإدارة</a></p></main></body></html>`);
};

/**
 * A failure while serving the engineer shell, written to the incident log.
 *
 * This mount lives outside `createApp` — `index.ts` adds it after the app is built — so a 500 from
 * here never reaches the app's middleware stack or its error handler, and the default Express
 * handler answers with a stack trace printed to stderr and nothing else. A shell that cannot be
 * read is the failure that makes every engineer's phone show a blank page, which is exactly the
 * kind an operator has to be told about.
 */
export type RecordShellError = (req: Request, error: unknown, status: number) => void;

/** Mount the Expo engineer client without letting its deep links fall through to the manager SPA. */
export function mountEngineerWebClient(app: Express, directory: string, recordError?: RecordShellError): void {
  const root = resolve(directory);
  const index = join(root, 'index.html');

  // The engineer site stores its browser session in origin-scoped storage. Keep the web policy
  // strict and permit only Apple's official JS SDK when configured; manager pages get no change.
  app.use('/app', (req, res, next) => {
    res.setHeader('Content-Security-Policy', contentSecurityPolicy(req.headers.host, 'engineer'));
    // Google/Apple OAuth returns to a same-origin popup; `same-origin` from Helmet would sever
    // window.opener when that popup visits the provider and prevent the ID token from returning.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  if (!existsSync(index)) {
    app.get('/app', unavailable);
    app.get('/app/', unavailable);
    app.get('/app/{*path}', unavailable);
    return;
  }

  /*
   * One failure, one line.
   *
   * `sendFile` reports its error to this callback, and the response it produces is also seen by
   * the app's `finish` watcher — so the line could be written twice. It is not, because the two
   * callers answer the failure themselves (no `next(error)`, so Express never reaches its default
   * handler) and the reporter passed in from `index.ts` marks the request as recorded. A direct
   * test asserts the count rather than trusting that reasoning.
   */
  const sendIndex = (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(index, error => {
      if (!error) return;
      recordError?.(req, error, 500);
      res.status(500).end();
    });
  };

  // Expo's filenames are content-hashed. Keep those assets cacheable, while the HTML shell is
  // always fresh so a deployment cannot leave iPhone Safari pointing at removed bundles.
  app.use('/app', express.static(root, {
    index: false,
    maxAge: '1d',
    fallthrough: true,
    setHeaders(res) { res.setHeader('X-Content-Type-Options', 'nosniff'); },
  }));

  app.get('/app', sendIndex);
  app.get('/app/', sendIndex);
  app.get('/app/{*path}', (req, res) => {
    const relativePath = req.path.replace(/^\/app\/?/, '');
    // Existing files were served by express.static. Missing files (especially JS/CSS) must stay
    // 404s instead of returning HTML with the wrong MIME type or falling through to the manager.
    if (extname(relativePath) || !req.accepts('html')) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).type('text/plain').send('Not found');
    }
    return sendIndex(req, res);
  });
}
