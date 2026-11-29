#!/usr/bin/env node
// A fresh directory, not an operator-supplied filename: never reset an existing database.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const directory = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'elhelp-playwright-')));
const dbPath = join(directory, 'e2e.db');
try {
  writeFileSync(join(directory, '.elhelp-e2e'), 'disposable\n', { flag: 'wx' });
  if (process.env.E2E_DB_PATH) console.warn('E2E_DB_PATH is ignored: this run uses a fresh disposable database.');
  const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
  const result = spawnSync(process.execPath, [cli, 'test', ...process.argv.slice(2)], {
    stdio: 'inherit',
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, E2E_DB_PATH: dbPath, E2E_WORK_DIR: directory },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
