import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The Android workflows are the only build path the office cannot run by hand.
 *
 * Everything else in this repository is checked by running it: the server has 1000+ tests, the
 * dashboard is built on every push. The APK and AAB are built on a GitHub runner, by a human
 * pressing «Run workflow», usually once per release. That is exactly the shape of code that rots
 * silently — nothing fails until somebody needs an upload and gets a broken one.
 *
 * And it did. The AAB workflow was run once (run 47638171202) and failed in 29 seconds with
 * «Android SDK not found». Two fixes landed afterwards and *neither was ever exercised*, because
 * the only way to exercise them is to spend forty runner minutes. These assertions are cheap and
 * they fail on the specific regressions that would otherwise be discovered by a failed release:
 *
 *   - an unbounded job (the AAB job had no timeout at all, so a hung Gradle holds a runner for
 *     the six-hour default and never reports);
 *   - a workflow that writes the upload key to disk and never removes it;
 *   - a workflow that half-configures the signing file, so Gradle accepts it and Play refuses it;
 *   - a dispatch input defaulted to the template domain, which bakes a dead address into the app.
 *
 * These are text assertions, not a build. They cannot prove the AAB compiles — only a runner can.
 * They prove the four mistakes above cannot come back without a red test.
 */

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (name: string) => readFileSync(`${root}/.github/workflows/${name}`, 'utf8');

const ANDROID_WORKFLOWS = ['android-apk.yml', 'android-aab.yml', 'release.yml'] as const;

/**
 * Every job in a workflow file, with its own `timeout-minutes` — read from the file's structure.
 *
 * The first version of this test counted `timeout-minutes:` lines in the whole file and asserted
 * the count was above zero. That passes on one bounded job and one unbounded job in the same
 * workflow, which is exactly the defect it exists to catch: it was verified by adding a second,
 * unbounded job to android-apk.yml and watching the test stay green.
 *
 * No YAML parser is used on purpose. The only one in the tree is `js-yaml`, which arrives through
 * expo — a transitive dependency of the mobile app, not something this suite can rely on, and a
 * test that breaks because expo changed its bundler is a test nobody trusts. Workflow files are
 * flat: jobs are 2-space keys under `jobs:`, and everything a job owns is indented past that.
 */
function jobsOf(source: string): Array<{ name: string; timeout: number | null; runsOn: boolean }> {
  const lines = source.split('\n');
  const start = lines.findIndex(line => /^jobs:\s*$/.test(line));
  if (start < 0) return [];
  const jobs: Array<{ name: string; timeout: number | null; runsOn: boolean }> = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) break; // left the jobs block
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (!header) continue;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(next)) break;
      if (!/^\s/.test(next) && next.trim()) break;
      block.push(next);
    }
    const body = block.join('\n');
    const timeout = body.match(/^ {4}timeout-minutes:\s*(\d+)\s*$/m);
    jobs.push({ name: header[1], timeout: timeout ? Number(timeout[1]) : null, runsOn: /^ {4}runs-on:/m.test(body) });
  }
  return jobs;
}

test('every job is bounded by a timeout, counted per job rather than per file', () => {
  for (const name of ANDROID_WORKFLOWS) {
    const jobs = jobsOf(read(name));
    assert.ok(jobs.length > 0, `${name} declares no job`);
    for (const job of jobs) {
      assert.ok(job.runsOn, `${name} job «${job.name}» declares no runner`);
      // An unbounded job is not a longer build, it is a build that never reports: a hung Gradle
      // download holds a runner for the six-hour default. This is the defect the AAB job had.
      assert.ok(job.timeout !== null,
        `${name} job «${job.name}» has no timeout-minutes`);
      assert.ok(job.timeout! > 0 && job.timeout! <= 120,
        `${name} job «${job.name}» timeout ${job.timeout} is outside 1..120 minutes`);
    }
  }
});

test('the job scanner reads a two-job file as two jobs', () => {
  // The scanner is the one piece of this suite with logic of its own, so it is tested directly.
  // A two-job workflow where only one is bounded must come back as one bounded and one not —
  // a count of `timeout-minutes:` lines cannot tell the difference, and that was the bug.
  const fixture = [
    'name: x',
    'on:',
    '  push:',
    'jobs:',
    '  first:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    steps:',
    '      - run: echo one',
    '  second:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo two',
    '',
  ].join('\n');
  const jobs = jobsOf(fixture);
  assert.deepEqual(jobs.map(job => [job.name, job.timeout]), [['first', 15], ['second', null]]);
});

test('any workflow that writes the upload key also removes it', () => {
  for (const name of ANDROID_WORKFLOWS) {
    const source = read(name);
    const writes = /mobile\/elhelp-release\.keystore/.test(source);
    if (!writes) continue;
    assert.match(source, /rm -f mobile\/elhelp-release\.keystore mobile\/keystore\.properties/,
      `${name} writes the upload key to disk and never deletes it`);
    // The deletion has to survive a failed build, or the failing run is the one that leaves it.
    assert.match(source, /if: always\(\)/,
      `${name} must clean the key up even when the build fails`);
  }
});

test('the signing file is written with all four values the plugin requires', () => {
  // `withReleaseSigning` throws unless storeFile/storePassword/keyAlias/keyPassword are all
  // present, and opens the key with keyPassword. Writing the store password into that slot
  // produces a properties file Gradle accepts and then fails to open — a signing error with no
  // obvious cause. `npm run keystore` creates the key with KEY_PASSWORD (falling back to the
  // store password only when unset), so a workflow that never reads it can never open such a key.
  for (const name of ['android-aab.yml', 'release.yml'] as const) {
    // Strip comments first. A comment that *explains* the key password contains the string
    // «KEY_PASSWORD», so a naive check passed on a file that had already lost the value — the
    // test asserted that the word appeared somewhere, not that the code read it.
    const source = read(name).split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
    assert.match(source, /echo "storeFile=/, `${name} does not write storeFile`);
    assert.match(source, /echo "storePassword=\$\{KEYSTORE_PASSWORD/, `${name} does not write storePassword`);
    assert.match(source, /echo "keyAlias=/, `${name} does not write keyAlias`);
    assert.match(source, /echo "keyPassword=/, `${name} does not write keyPassword`);
    // The value written in the keyPassword slot must come from a key password, falling back to the
    // store password only when none was supplied. Writing the store password there is the bug that
    // makes a key with a distinct key password impossible to open.
    assert.match(source, /echo "keyPassword=\$\{KEY_PASSWORD:-\$KEYSTORE_PASSWORD\}"/,
      `${name} writes the store password into keyPassword, so it can only open a key whose key password equals its store password`);
    assert.match(source, /KEY_PASSWORD: \$\{\{ secrets\.ANDROID_KEY_PASSWORD \}\}/,
      `${name} does not pass ANDROID_KEY_PASSWORD into the step that writes the signing file`);
  }
});

test('no dispatch input defaults to the template domain', () => {
  // The address is baked in at build time. A default nobody edits produces an app that installs,
  // opens, and can never reach a server — the failure surfaces to a field engineer, not to CI.
  for (const name of ['android-apk.yml', 'android-aab.yml'] as const) {
    const source = read(name);
    assert.ok(!/default: 'https:\/\/tracking\.example\.com'/.test(source),
      `${name} defaults api_url to the template domain`);
    assert.match(source, /default: ''/, `${name} should leave api_url empty and refuse it in the step`);
  }
});

test('a tag with no address ships source instead of failing the release', () => {
  /*
   * `v*` fires `release.yml` and `android-apk.yml` together, and both need an address that is
   * baked into the app at build time. Before this, an unset `ELHELP_API_URL` ended the whole
   * release at its first step: the tag produced no release at all — no source, no APK, and a red
   * run whose message named a repository setting the person tagging cannot read.
   *
   * The behaviour that must not come back is «refuse the tag». A dispatch is different: somebody
   * pressed the button for an APK, so an empty address has to stop it.
   */
  const apk = read('android-apk.yml');
  assert.match(apk, /ON_TAG: \$\{\{ github\.event_name == 'push' \}\}/,
    'android-apk.yml no longer tells a tag apart from a dispatch');
  assert.match(apk, /push:\s*\n\s*tags: \['v\*'\]/, 'android-apk.yml should still run on tags');
  assert.match(apk, /if: needs\.address\.outputs\.url != ''/,
    'the apk job must not build without an address');
  assert.match(apk, /echo "url=" >> "\$GITHUB_OUTPUT"/, 'a tag without an address should resolve to empty, not fail');

  const release = read('release.yml');
  assert.match(release, /if: needs\.address\.outputs\.url == ''/,
    'release.yml has no source-only path, so an unset address leaves the tag with no release');
  assert.match(release, /gh release create "\$\{GITHUB_REF_NAME\}"/,
    'the source-only job should still create the release');
});

test('the signing plugin resolves mobile/ from its own location, not the caller cwd', () => {
  const plugin = readFileSync(`${root}/mobile/plugins/withReleaseSigning.js`, 'utf8');
  // `process.cwd()` is only mobile/ when the build started there. A plugin that silently stops
  // signing otherwise produces an unsigned bundle that Play rejects *after* upload.
  assert.ok(!/props\.projectRoot \|\| process\.cwd\(\)/.test(plugin),
    'withReleaseSigning falls back to process.cwd() for its project root');
  assert.match(plugin, /path\.resolve\(__dirname, '\.\.'\)/,
    'withReleaseSigning should resolve mobile/ from plugins/.. — a path that cannot drift');
});

test('the workflows never write the key into a committed path', () => {
  // `.gitignore` keeps both names out, but a workflow that wrote them somewhere else — or into
  // an artifact glob — would ship the key with the build. The upload step must name only the
  // bundle.
  for (const name of ANDROID_WORKFLOWS) {
    const source = read(name);
    const uploads = source.match(/path: out\/\*\.(apk|aab)/g) ?? [];
    if (!uploads.length) continue;
    for (const upload of uploads) {
      assert.ok(!/keystore|properties/.test(upload), `${name} uploads the signing material`);
    }
  }
  const ignore = readFileSync(`${root}/.gitignore`, 'utf8');
  assert.match(ignore, /\*\.keystore/, '.gitignore must keep keystores out');
  assert.match(ignore, /keystore\.properties/, '.gitignore must keep keystore.properties out');
});

test('every workflow file is valid enough to be found by CI', () => {
  // A YAML file that does not parse makes GitHub skip the workflow with no error anywhere the
  // developer looks. There is no YAML parser in this repo's dependencies on purpose, so this
  // checks the two things a hand edit breaks: the `on:` trigger and a `jobs:` block with a
  // `runs-on` runner.
  const files = readdirSync(`${root}/.github/workflows`).filter(name => name.endsWith('.yml'));
  assert.ok(files.length >= 4, `expected the four workflows, found ${files.join(', ')}`);
  for (const name of files) {
    const source = read(name);
    assert.match(source, /^name: /m, `${name} has no workflow name`);
    assert.match(source, /^on:/m, `${name} has no trigger`);
    assert.match(source, /^jobs:/m, `${name} has no jobs block`);
    assert.match(source, /runs-on: /, `${name} declares no runner`);
    assert.ok(!/\t/.test(source), `${name} contains a tab — YAML rejects tabs for indentation`);
  }
});
