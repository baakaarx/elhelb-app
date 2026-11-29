import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Prune only our own regular archives, after the caller has published a verified snapshot. */
export function pruneBackups(directory, mode, now = new Date()) {
  if (!['daily', 'monthly'].includes(mode)) throw new Error('Invalid backup mode');
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Invalid time');
  const currentMonth = now.getFullYear() * 12 + now.getMonth();
  let removed = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue; // Never follow a symlink, even one named like an archive.
    const match = /^mandoub-(\d{4})-(\d{2})-(\d{2})_\d{4}-[A-Za-z0-9]+\.db\.gz$/.exec(entry.name);
    if (!match) continue;
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    const calendar = new Date(year, month - 1, day, 12);
    if (calendar.getFullYear() !== year || calendar.getMonth() !== month - 1 || calendar.getDate() !== day) continue;
    if (new Date(year, month - 1, day) > new Date(now.getFullYear(), now.getMonth(), now.getDate())) continue;
    const path = join(directory, entry.name);
    const age = now.getTime() - statSync(path).mtimeMs;
    if (age < 0) continue; // Clock corrections or copies from the future must not be erased.
    const monthsOld = currentMonth - (year * 12 + month - 1);
    const expired = mode === 'daily' ? age >= 30 * 86400000 : monthsOld >= 12;
    if (expired) { unlinkSync(path); removed++; }
  }
  return removed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, mode] = process.argv;
  if (!directory || !mode) throw new Error('Usage: node backup-retention.mjs DIRECTORY daily|monthly');
  console.log(`old ${mode} backups removed: ${pruneBackups(directory, mode)}`);
}
