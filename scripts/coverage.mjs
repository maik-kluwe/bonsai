// Line coverage per file for src/ (TypeScript) and media/ (the scripts of the web pages): `make coverage`.
//
// Node's own report (--experimental-test-coverage) covers what runs in the test process. The scripts of media/ run
// inside jsdom there (see src/test/dom.ts, which names each script after its file), so Node does not attribute them.
// Both runs write raw V8 coverage into one folder (NODE_V8_COVERAGE); this script reads it for media/, merges all
// test processes and all page instances, and takes src/ from Node's lcov report (with source maps, so lines are TypeScript lines).
//
// Counting as in Node's report: every line counts, blank ones included; a line is uncovered only when all of it lies in code that never ran.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'bonsai-cov-'));
const lcov = join(dir, 'src.lcov');
const args = process.argv.slice(2);
const showLines = args.includes('--lines'); // also list the lines no test ran
const only = args.filter(a => !a.startsWith('--')); // optional: test files to run (default all)

const tsc = spawnSync('npx', ['tsc', '-p', '.'], { cwd: root, stdio: 'inherit', shell: true });
if (tsc.status !== 0) process.exit(tsc.status ?? 1);

const tests = only.length ? only : readdirSync(join(root, 'out', 'test')).filter(f => f.endsWith('.test.js')).map(f => `out/test/${f}`);
const run = spawnSync(process.execPath, [
  '--test', '--enable-source-maps', '--experimental-test-coverage',
  '--test-reporter=lcov', `--test-reporter-destination=${lcov}`, ...tests,
], { cwd: root, env: { ...process.env, NODE_V8_COVERAGE: dir }, stdio: ['ignore', 'ignore', 'inherit'] });
if (run.status !== 0) console.error(`\nSome tests failed (exit ${run.status}); the numbers below are from this run anyway.\n`);

// ---- src/: from Node's lcov
const rows = new Map(); // file -> { total, hit, missed: line numbers }
let cur = null;
for (const line of readFileSync(lcov, 'utf8').split(/\r?\n/)) {
  if (line.startsWith('SF:')) {
    const f = line.slice(3).split(sep).join('/');
    cur = f.startsWith('src/') && !f.startsWith('src/test/') ? { total: 0, hit: 0, missed: [] } : null;
    if (cur) rows.set(f, cur);
  } else if (cur && line.startsWith('LF:')) cur.total = Number(line.slice(3));
  else if (cur && line.startsWith('LH:')) cur.hit = Number(line.slice(3));
  else if (cur && /^DA:\d+,0$/.test(line)) cur.missed.push(Number(line.slice(3, -2)));
}

// ---- media/: from the raw V8 files
const mediaDir = join(root, 'media');
const masks = new Map(); // file URL -> Uint8Array, 1 = ran at least once somewhere
for (const f of readdirSync(dir).filter(n => n.startsWith('coverage-') && n.endsWith('.json'))) {
  for (const script of JSON.parse(readFileSync(join(dir, f), 'utf8')).result) {
    if (!script.url.startsWith('file:') || !script.url.endsWith('.js')) continue;
    const path = fileURLToPath(script.url);
    if (!path.startsWith(mediaDir + sep)) continue;
    const size = readFileSync(path, 'utf8').length;
    const ranges = script.functions.flatMap(fn => fn.ranges).sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
    const mask = masks.get(script.url) ?? new Uint8Array(size);
    const mine = new Uint8Array(size);
    for (const r of ranges) mine.fill(r.count > 0 ? 1 : 0, r.startOffset, Math.min(r.endOffset, size)); // inner ranges come later and win
    for (let i = 0; i < size; i++) mask[i] |= mine[i];
    masks.set(script.url, mask);
  }
}
for (const name of readdirSync(mediaDir).filter(n => n.endsWith('.js'))) {
  const full = join(mediaDir, name);
  const text = readFileSync(full, 'utf8');
  const mask = masks.get(pathToFileURL(full).href); // undefined: no test ran the file at all
  let total = 0, hit = 0, pos = 0, n = 0;
  const missed = [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop(); // the end of the last line is no line of its own
  for (const line of lines) {
    const start = pos; pos += line.length + 1;
    total++; n++;
    let ran = false;
    if (!line.trim()) ran = !!mask && mask[start] === 1; // a blank line counts with the code around it, as in Node's report
    else for (let i = start; mask && i < start + line.length && !ran; i++) if (mask[i] && !/\s/.test(text[i])) ran = true;
    if (ran) hit++; else missed.push(n);
  }
  rows.set(`media/${name}`, { total, hit, missed });
}

// ---- report
const pct = r => (r.total ? (100 * r.hit / r.total).toFixed(1) : '100.0');
const sum = filter => [...rows].filter(([f]) => filter(f)).reduce((a, [, r]) => ({ total: a.total + r.total, hit: a.hit + r.hit }), { total: 0, hit: 0 });
/** 3, 4, 5, 9 as "3-5, 9" */
const spans = ns => ns.reduce((out, n) => (out.length && out.at(-1)[1] === n - 1 ? (out.at(-1)[1] = n, out) : [...out, [n, n]]), []).map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(', ');
const pad = (s, n) => String(s).padStart(n);
console.log('file'.padEnd(44) + pad('lines', 7) + pad('covered', 9) + pad('%', 8));
for (const [f, r] of [...rows].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(f.padEnd(44) + pad(r.total, 7) + pad(r.hit, 9) + pad(pct(r), 8));
  if (showLines && r.missed.length) console.log(`    not run: ${spans(r.missed)}`);
}
console.log('-'.repeat(68));
for (const [label, filter] of [['src/', f => f.startsWith('src/')], ['media/', f => f.startsWith('media/')], ['total', () => true]]) {
  const r = sum(filter);
  console.log(label.padEnd(44) + pad(r.total, 7) + pad(r.hit, 9) + pad(pct(r), 8));
}
rmSync(dir, { recursive: true, force: true });
process.exit(run.status ?? 0);
