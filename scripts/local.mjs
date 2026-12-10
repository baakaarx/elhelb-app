#!/usr/bin/env node
/**
 * `npm run local` — start the server on this machine with no setup at all.
 *
 * The server refuses to boot without `ADMIN_PASSWORD`, because an installation with no manager
 * cannot be administered — that refusal is right, and it is what someone meets after unzipping the
 * source and running `npm start`. `server/.env` is gitignored, so it is never inside the download.
 *
 * This writes that file if it is missing and then starts the server. It answers on both addresses a
 * local test uses: `localhost` on the machine itself, and the machine's IPv4 so a phone on the same
 * Wi-Fi can reach it. Both go into ALLOWED_ORIGINS, because a request from the other one is refused
 * with an empty screen and nothing in the console that names the reason.
 *
 * Values it writes are a throwaway test account on a local database — never for a real deployment.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const envPath = join(root, 'server', '.env');
const PORT = process.env.PORT || '3000';

/**
 * Every regular file under `dir`, recursively. Used only to find the newest source timestamp, so it
 * stays deliberately small: no filtering, no sorting, and `node_modules` is never under these paths.
 */
function newestUnder(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...newestUnder(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

/** The first real IPv4 this machine has, the one a phone on the same network would dial. */
function lanAddress() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

const lan = lanAddress();
const origins = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
if (lan) origins.push(`http://${lan}:${PORT}`);

const config = [
  'NODE_ENV=development',
  `PORT=${PORT}`,
  'DB_PATH=./data/local.db',
  'ADMIN_EMAIL=admin@test.local',
  'ADMIN_PASSWORD=AdminPassword1234',
  `ALLOWED_ORIGINS=${origins.join(',')}`,
  'TIMEZONE=Africa/Cairo',
  'HOST=0.0.0.0',
  'TRUST_PROXY=false',
  'RETENTION_DAYS=365',
  'STALE_GPS_MINUTES=10',
  'IDLE_REASON_MINUTES=60',
].join('\n') + '\n';

if (!existsSync(envPath)) {
  writeFileSync(envPath, config, 'utf8');
  console.log('  كوّنت server/.env — أول مرة بس');
} else {
  // The laptop's address changes between networks; a stale origin is an empty screen with no error.
  const current = readFileSync(envPath, 'utf8');
  if (!current.includes('ADMIN_PASSWORD=')) {
    console.log('  server/.env مالوش كلمة مرور — بكتب واحد جديد');
    writeFileSync(envPath, config, 'utf8');
  } else {
    console.log('  server/.env موجود — زي ما هو');
  }
}

mkdirSync(join(root, 'server', 'data'), { recursive: true });

const bar = '='.repeat(46);
console.log(`
${bar}
  الهلب — شغال محليًا
${bar}

  على اللاب:      http://localhost:${PORT}
${lan ? `  على التليفون:   http://${lan}:${PORT}/app/` : ''}
  تطبيق المهندس:  http://localhost:${PORT}/app/

  مدير:    admin@test.local
           AdminPassword1234
  مهندس:   اعمله من اللوحة ← المهندسين ← أضف

${bar}
  للإيقاف: Ctrl+C
`);

/*
 * Refuse to start a build that is older than the source.
 *
 * The failure this prevents is silent and expensive: `git pull` brings new code, `npm run local`
 * starts the *old* bundle, and the browser shows a screen that no longer matches the repository —
 * with the new files right there on disk. Comparing the newest source file against the entrypoint
 * catches it before anything boots.
 */
const entry = join(root, 'server', 'dist', 'index.js');
if (!existsSync(entry)) {
  console.error('\n✖ مفيش بناء. شغّل الأول:  npm run build\n');
  process.exit(1);
}
const builtAt = statSync(entry).mtimeMs;
const watched = ['server/src', 'dashboard/src', 'mobile/src'].flatMap(dir => newestUnder(join(root, dir)));
const newer = watched.find(file => statSync(file).mtimeMs > builtAt);
if (newer) {
  console.error(`
✖ البناء أقدم من الكود.

  أحدث ملف:  ${newer.replace(root + '/', '')}
  وقت البناء: ${new Date(builtAt).toLocaleString('ar-EG')}

  شغّل:  npm run build
`);
  process.exit(1);
}

const child = spawn(process.execPath, [entry], { stdio: 'inherit' });
child.on('exit', code => process.exit(code ?? 0));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
