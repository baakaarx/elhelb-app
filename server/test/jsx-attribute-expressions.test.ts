import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import test from 'node:test';

/**
 * A JSX expression inside a quoted attribute is not an expression.
 *
 * `placeholder="سعر {selected?.unit ?? 'الوحدة'} الواحدة"` compiles: the braces sit inside a string
 * literal, so they reach the browser as text. The purchases screen showed the storekeeper
 *
 *     سعر الـ"الوحدة"؟؟ ? selected?.unit 'الوحدة'}
 *
 * in the cost box, and neither tsc nor any test said a word — it is valid TypeScript, wrong only
 * to a person reading the screen. The same holds for `title`, `alt` and `aria-label`, which a
 * screen reader would read aloud.
 *
 * This is a text scan, not a parser: it walks the quoted attributes of both UIs. Template literals
 * written with braces — attr={`...`} — are not quoted and are not inspected, which is the fix the
 * purchases screen now uses.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const SOURCES = ['dashboard/src', 'mobile/src'];
const ATTR = /(?:placeholder|title|alt|aria-label|accessibilityLabel|accessibilityHint)="([^"]*)"/g;

const files: string[] = [];
for (const dir of SOURCES) {
  let entries: string[];
  try { entries = readdirSync(join(root, dir)); } catch { continue; }
  for (const entry of entries) if (/\.tsx?$/.test(entry)) files.push(join(root, dir, entry));
}

test('no quoted JSX attribute carries an expression instead of text', () => {
  assert.ok(files.length > 0, 'the scan must find the screens it is meant to guard');
  const offenders: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(ATTR)) {
      if (/[{}]/.test(match[1])) offenders.push(`${relative(root, file)}: ${match[0].slice(0, 100)}`);
    }
  }
  assert.deepEqual(offenders, [], `a quoted attribute shows its braces to the user:\n${offenders.join('\n')}`);
});
