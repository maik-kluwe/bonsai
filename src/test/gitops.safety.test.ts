import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import * as path from 'path';
import { FlowHarness } from './flowHarness';
import { handleRepoMessage } from '../window/messages';
import { applyHunk, applyLines, discardFiles, runAbort, runCommit } from '../window/flows';
import { hunkBody, parseDiff } from '../git/diff';
import { snapshotSignature } from '../data/snapshot';

// Git operations at their edges: autostash, bytes that are not UTF-8, user settings, file names that are patterns,
// hooks and prompts during a push.

let h: FlowHarness;
afterEach(() => h?.dispose());

/** Raw bytes of a Git object or of a file in the working tree. */
const blob = (spec: string) => execFileSync('git', ['show', spec], { cwd: h.t.dir, encoding: 'buffer' });
const file = (rel: string) => readFileSync(path.join(h.t.dir, rel));
const bytes = (b: Buffer) => JSON.stringify(b.toString('latin1'));

/** The body of hunk `index` of the diff the view shows, as the view sends it back in `expect`. */
async function expectOf(rel: string, staged: boolean, untracked = false, index = 0): Promise<string[]> {
  return hunkBody(parseDiff(await h.svc.diffLocal(rel, staged, untracked, 3)).hunks[index]);
}
async function hunk(rel: string, staged: boolean, action: 'stage' | 'unstage' | 'discard', untracked = false) {
  await h.repo.status();
  await applyHunk(h.ctx, { path: rel, staged, index: 0, action, context: 3, expect: await expectOf(rel, staged, untracked) });
}

// ---------- 1 ----------

describe('1: pull with merge, autostash and a conflict from upstream', () => {
  /** main and up both change a.txt; b.txt is staged on main. */
  function setup() {
    h = new FlowHarness();
    const { t } = h;
    t.commitFile('a.txt', 'one\n', 'base');
    t.commitFile('b.txt', 'b\n', 'adds b');
    t.git('branch', 'up');
    t.git('checkout', '-q', 'up');
    t.commitFile('a.txt', 'UP\n', 'upstream');
    t.git('checkout', '-q', 'main');
    t.commitFile('a.txt', 'MAIN\n', 'local');
    t.write('b.txt', 'B\n');
    t.git('add', 'b.txt');
  }
  const leftovers = () => existsSync(path.join(h.t.dir, '.git', 'bonsai-rebase'));

  test('committing the resolved merge brings the staged file back as staged', async () => {
    setup();
    const outcome = await h.svc.integrate('up', { rebase: false, autostash: true });
    assert.equal(outcome.conflicted, true);
    h.t.write('a.txt', 'resolved\n');
    h.t.git('add', 'a.txt');
    await h.repo.status();
    await runCommit(h.ctx, 'Merge up', false);
    assert.deepEqual(h.t.status(), ['M  b.txt'], `leftovers after the commit: ${leftovers()}`);
  });

  test('aborting the merge brings the staged file back as staged, and leaves nothing behind', async () => {
    setup();
    await h.svc.integrate('up', { rebase: false, autostash: true });
    await h.repo.status();
    await runAbort(h.ctx);
    assert.deepEqual({ status: h.t.status(), leftovers: leftovers() }, { status: ['M  b.txt'], leftovers: false });
  });

  test('the note of that pull does not stage an old version during a later rebase that Bonsai did not start', async () => {
    setup();
    await h.svc.integrate('up', { rebase: false, autostash: true });
    h.t.write('a.txt', 'resolved\n');
    h.t.git('add', 'a.txt');
    await h.repo.status();
    await runCommit(h.ctx, 'Merge up', false);
    h.t.git('checkout', '--', 'b.txt'); // the user throws the change to b.txt away
    // later, in a terminal: a rebase that stops on a conflict; Continue in Bonsai
    h.t.git('checkout', '-q', '-b', 'side', 'up');
    h.t.commitFile('a.txt', 'SIDE\n', 'side');
    h.t.tryGit('rebase', 'main');
    h.t.write('a.txt', 'side resolved\n');
    h.t.git('add', 'a.txt');
    await h.svc.rebaseContinue();
    assert.deepEqual(h.t.status(), [], 'b.txt was thrown away and must not come back as staged');
  });
});

// ---------- 2 ----------

describe('2: hunks and lines of files that are not UTF-8', () => {
  const latin1 = (s: string) => Buffer.from(s, 'latin1');

  test('Latin-1: staging a hunk that adds a line stages the bytes of the file', async () => {
    h = new FlowHarness();
    h.t.commitFile('f.txt', 'a\nb\nc\n');
    h.t.write('f.txt', latin1('a\nb\nM\xe4rz\nc\n'));
    await hunk('f.txt', false, 'stage');
    assert.equal(bytes(blob(':f.txt')), bytes(file('f.txt')));
  });

  test('Latin-1: staging works when the context holds such a line', async () => {
    h = new FlowHarness();
    h.t.commitFile('f.txt', latin1('Gr\xf6\xdfe\nb\nc\n'));
    h.t.write('f.txt', latin1('Gr\xf6\xdfe\nB\nc\n'));
    const error = await hunk('f.txt', false, 'stage').then(() => '', e => String((e as Error).message));
    assert.equal(bytes(blob(':f.txt')), bytes(file('f.txt')), `error: ${error}`);
  });

  test('Latin-1: discarding a hunk that removed a line brings the line back byte for byte', async () => {
    h = new FlowHarness();
    h.t.commitFile('f.txt', latin1('a\nM\xe4rz\nc\n'));
    h.t.write('f.txt', 'a\nc\n');
    await hunk('f.txt', false, 'discard');
    assert.equal(bytes(file('f.txt')), bytes(blob('HEAD:f.txt')));
  });

  test('Latin-1: unstaging a hunk that removed a line puts the line back into the index byte for byte', async () => {
    h = new FlowHarness();
    h.t.commitFile('f.txt', latin1('a\nM\xe4rz\nc\n'));
    h.t.write('f.txt', 'a\nc\n');
    h.t.git('add', 'f.txt');
    await hunk('f.txt', true, 'unstage');
    assert.equal(bytes(blob(':f.txt')), bytes(blob('HEAD:f.txt')));
  });

  test('CP1252: staging one line stages that line byte for byte', async () => {
    h = new FlowHarness();
    h.t.commitFile('f.txt', 'a\nb\n');
    h.t.write('f.txt', latin1('a\n\x80 5\nb\n\x93q\x94\n'));
    await h.repo.status();
    const expect = await expectOf('f.txt', false);
    const first = parseDiff(await h.svc.diffLocal('f.txt', false, false, 3)).hunks[0].lines.findIndex(l => l.t === '+');
    await applyLines(h.ctx, { path: 'f.txt', staged: false, hunk: 0, lines: [first], action: 'stage', context: 3, expect });
    assert.equal(bytes(blob(':f.txt')), bytes(latin1('a\n\x80 5\nb\n')));
  });
});

// ---------- 3 ----------

describe('3: settings of the user and file names that are patterns', () => {
  test('diff.noprefix: a hunk of dir/a.txt is staged there, not into a.txt at the top', async () => {
    h = new FlowHarness();
    h.t.write('a.txt', '1\n2\n3\n');
    h.t.write('dir/a.txt', '1\n2\n3\n');
    h.t.commit('base');
    h.t.git('config', 'diff.noprefix', 'true');
    h.t.write('dir/a.txt', '1\nX\n3\n');
    const error = await hunk('dir/a.txt', false, 'stage').then(() => '', e => String((e as Error).message));
    assert.deepEqual(h.t.status(), ['M  dir/a.txt'], `error: ${error}`);
  });

  test('diff.noprefix: a hunk of a file at the top can be staged', async () => {
    h = new FlowHarness();
    h.t.commitFile('a.txt', '1\n2\n3\n');
    h.t.git('config', 'diff.noprefix', 'true');
    h.t.write('a.txt', '1\nX\n3\n');
    const error = await hunk('a.txt', false, 'stage').then(() => '', e => String((e as Error).message));
    assert.deepEqual(h.t.status(), ['M  a.txt'], `error: ${error}`);
  });

  test('diff.external: a hunk of an untracked file can be staged', async () => {
    h = new FlowHarness();
    h.t.commitFile('a.txt', 'a\n');
    h.t.git('config', 'diff.external', 'false');
    h.t.write('new.txt', 'n\n');
    const error = await hunk('new.txt', false, 'stage', true).then(() => '', e => String((e as Error).message).split('\n')[0]);
    assert.deepEqual(h.t.status(), ['A  new.txt'], `error: ${error}`);
  });

  test('a textconv driver: the hunk is staged from the real content, not from what textconv made of it', async () => {
    h = new FlowHarness();
    h.t.write('.gitattributes', '*.txt diff=upper\n');
    h.t.commitFile('a.txt', 'a\nb\n');
    h.t.git('config', 'diff.upper.textconv', 'tr a-z A-Z <');
    h.t.write('a.txt', 'a\nc\n');
    const error = await hunk('a.txt', false, 'stage').then(() => '', e => String((e as Error).message).split('\n')[0]);
    assert.equal(blob(':a.txt').toString(), 'a\nc\n', `error: ${error}`);
  });

  /** "[ab].txt" is also a pattern that matches a.txt and b.txt. */
  function patterned() {
    h = new FlowHarness();
    h.t.write('[ab].txt', 'x\n');
    h.t.write('a.txt', 'a\n');
    h.t.write('b.txt', 'b\n');
    h.t.commit('base');
  }

  test('the diff of "[ab].txt" holds that file only', async () => {
    patterned();
    h.t.write('[ab].txt', 'X\n');
    h.t.write('a.txt', 'A\n');
    const diff = parseDiff(await h.svc.diffLocal('[ab].txt', false, false, 3));
    assert.equal(diff.hunks.length, 1, diff.hunks.map(x => x.raw.join(' | ')).join(' || '));
  });

  test('choosing a side for "[ab].txt" leaves the conflict in a.txt alone', async () => {
    patterned();
    h.t.git('checkout', '-q', '-b', 'up');
    h.t.write('[ab].txt', 'UP\n'); h.t.write('a.txt', 'UP\n'); h.t.commit('up');
    h.t.git('checkout', '-q', 'main');
    h.t.write('[ab].txt', 'MAIN\n'); h.t.write('a.txt', 'MAIN\n'); h.t.commit('main');
    h.t.tryGit('merge', 'up');
    await handleRepoMessage({ type: 'resolveUsing', paths: ['[ab].txt'], side: 'theirs' }, h.ctx);
    assert.deepEqual(h.t.status().sort(), ['M  [ab].txt', 'UU a.txt'].sort());
  });

  test('taking the side that deleted "[ab].txt" deletes no other file', async () => {
    patterned();
    h.t.git('checkout', '-q', '-b', 'up');
    h.t.git('rm', '-q', '--', ':(literal)[ab].txt'); h.t.commit('up deletes');
    h.t.git('checkout', '-q', 'main');
    h.t.write('[ab].txt', 'MAIN\n'); h.t.commit('main edits');
    h.t.tryGit('merge', 'up');
    await handleRepoMessage({ type: 'resolveUsing', paths: ['[ab].txt'], side: 'theirs' }, h.ctx);
    assert.deepEqual({ status: h.t.status(), a: existsSync(path.join(h.t.dir, 'a.txt')), b: existsSync(path.join(h.t.dir, 'b.txt')) },
      { status: ['D  [ab].txt'], a: true, b: true });
  });

  /**
   * The API's `Repository.clean` as the installed vscode.git runs it (extensions/git/dist/main.js): tracked files go to
   * `git checkout -q -- <paths>`; untracked ones to the trash, or, in a remote window, in a snap or with
   * `git.discardUntrackedChangesToTrash` off, to `git clean -f -q -- <paths>`. Neither has --literal-pathspecs.
   */
  const gitExtensionClean = (trash: boolean) => async (paths: string[]) => {
    const rels = paths.map(p => path.relative(h.t.dir, p));
    const untracked = new Set(h.repo.state.untrackedChanges.map(c => path.relative(h.t.dir, c.uri.fsPath)));
    const tracked = rels.filter(r => !untracked.has(r)), loose = rels.filter(r => untracked.has(r));
    if (loose.length) { if (trash) for (const r of loose) rmSync(path.join(h.t.dir, r)); else h.t.git('clean', '-f', '-q', '--', ...loose); }
    if (tracked.length) h.t.git('checkout', '-q', '--', ...tracked);
    await h.repo.status();
  };

  test('discarding "[ab].txt" keeps the edits in a.txt and b.txt (the Git extension\'s clean, as it runs it)', async () => {
    patterned();
    for (const f of ['[ab].txt', 'a.txt', 'b.txt']) h.t.write(f, 'edited\n');
    h.repo.clean = gitExtensionClean(true);
    await h.repo.status();
    await discardFiles(h.ctx, ['[ab].txt']);
    assert.deepEqual(h.t.status(), [' M a.txt', ' M b.txt']);
  });

  test('discarding the untracked "[uv].log" deletes no other untracked file, with the trash or without', async () => {
    h = new FlowHarness();
    h.t.commitFile('a.txt', 'a\n');
    for (const f of ['[uv].log', 'u.log', 'v.log']) h.t.write(f, 'x\n');
    h.repo.clean = gitExtensionClean(false);
    const left = () => ['[uv].log', 'u.log', 'v.log'].map(f => existsSync(path.join(h.t.dir, f)));
    await h.repo.status();
    await discardFiles(h.ctx, ['[uv].log']);
    assert.deepEqual(left(), [false, true, true]);
    assert.deepEqual(h.ui.trashed.map(f => path.basename(f)), ['[uv].log'], 'to the trash');
    // without the trash Bonsai runs `git clean` itself (deleteUntracked)
    h.ui.trashAnswer = false;
    h.t.write('[uv].log', 'x\n');
    await h.repo.status();
    await discardFiles(h.ctx, ['[uv].log']);
    assert.deepEqual(left(), [false, true, true]);
    assert.equal(h.ui.trashed.length, 1, 'not to the trash');
  });
});

// ---------- 4, 5 ----------

describe('4: a pre-push hook that says "Permission denied"', () => {
  let bare: string;
  afterEach(() => rmSync(bare, { recursive: true, force: true }));

  test('the push fails with the hook\'s words, and the hook runs once', async () => {
    h = new FlowHarness();
    bare = mkdtempSync(path.join(tmpdir(), 'bonsai-remote-'));
    execFileSync('git', ['-C', bare, 'init', '-q', '--bare', '-b', 'main']);
    h.t.git('remote', 'add', 'origin', bare);
    h.t.commitFile('f.txt', 'one\n');
    const hooks = path.join(h.t.dir, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\necho run >> .git/hook-runs\necho "Permission denied: pushes to main need a review"\nexit 1\n');
    chmodSync(path.join(hooks, 'pre-push'), 0o755);
    // As the Git extension pushes (vscode.git: `git push <remote> <spec>`, hooks included)
    let viaApi = 0;
    h.repo.push = (async (remote: string, spec: string) => { viaApi++; h.t.git('push', remote, spec); }) as typeof h.repo.push;
    const error = await handleRepoMessage({ type: 'push', branch: 'main', remote: 'origin', remoteBranch: 'main', track: false, tags: false, force: false }, h.ctx)
      .then(() => 'none', e => String((e as Error).message ?? e));
    const runs = readFileSync(path.join(h.t.dir, '.git', 'hook-runs'), 'utf8').split('\n').filter(Boolean).length;
    assert.deepEqual({ runs, viaApi, hookWords: /Permission denied: pushes to main/.test(error) }, { runs: 1, viaApi: 0, hookWords: true }, `error: ${error}`);
  });

  // isAuthFailure reads English text, so the push pins the language as vscode.git does (LC_ALL/LANG en_US.UTF-8);
  // with the extension host's German LANG and installed catalogs a failed sign-in would go unrecognised.
  test('the push runs Git with English messages, whatever the language of the system', async () => {
    h = new FlowHarness();
    bare = mkdtempSync(path.join(tmpdir(), 'bonsai-remote-'));
    execFileSync('git', ['-C', bare, 'init', '-q', '--bare', '-b', 'main']);
    h.t.git('remote', 'add', 'origin', bare);
    h.t.commitFile('f.txt', 'one\n');
    const hooks = path.join(h.t.dir, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\necho "LC_ALL=$LC_ALL LC_MESSAGES=$LC_MESSAGES LANGUAGE=$LANGUAGE LANG=$LANG" > .git/locale\n');
    chmodSync(path.join(hooks, 'pre-push'), 0o755);
    const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
    Object.assign(process.env, { LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de' });
    try {
      await h.svc.push({ branch: 'main', remote: 'origin', remoteBranch: 'main', track: false, tags: false, force: false });
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    const seen = readFileSync(path.join(h.t.dir, '.git', 'locale'), 'utf8').trim();
    // gettext: the locale is LC_ALL, else LC_MESSAGES, else LANG; a C locale ignores LANGUAGE, any other takes LANGUAGE first
    const v = (k: string) => new RegExp(`\\b${k}=(\\S*)`).exec(seen)?.[1] ?? '';
    const locale = v('LC_ALL') || v('LC_MESSAGES') || v('LANG');
    const english = /^(C|POSIX)(\.|$)/.test(locale) || /^en/.test(v('LANGUAGE') || locale);
    assert.ok(english, seen);
  });
});

describe('5: pushing a refspec (delete a remote branch, push a tag) never waits for a prompt', () => {
  let server: http.Server;
  afterEach(() => new Promise<void>(r => server.close(() => r())));

  test('Git runs with GIT_TERMINAL_PROMPT=0, as for the push of the dialog', async () => {
    h = new FlowHarness();
    server = http.createServer((_, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); res.end(); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    h.t.commitFile('f.txt', 'one\n');
    h.t.git('tag', 'v1');
    h.t.git('remote', 'add', 'origin', `http://127.0.0.1:${port}/r.git`);
    // A credential helper that notes how it was called and hands out a wrong password, so that Git never prompts
    const seen = path.join(h.t.dir, '.git', 'seen').replace(/\\/g, '/');
    h.t.git('config', '--add', 'credential.helper', '');
    h.t.git('config', '--add', 'credential.helper', `!f() { echo "prompt=$GIT_TERMINAL_PROMPT" >> "${seen}"; echo username=u; echo password=p; }; f`);
    const read = () => { const s = existsSync(seen) ? readFileSync(seen, 'utf8') : ''; rmSync(seen, { force: true }); return s.trim().split('\n'); };

    await h.svc.push({ branch: 'main', remote: 'origin', remoteBranch: 'main', track: false, tags: false, force: false }).catch(() => undefined);
    const viaPush = read();
    await h.svc.pushRefspec('origin', 'refs/tags/v1').catch(() => undefined);
    const viaRefspec = read();
    assert.ok(viaPush.length && viaPush.every(l => l === 'prompt=0'), `the test itself: push should see prompt=0, saw ${viaPush.join(', ')}`);
    assert.deepEqual([...new Set(viaRefspec)], ['prompt=0']);
  });
});

// ---------- 6 ----------

describe('6: the fingerprint of what the view shows', () => {
  test('a new remote without branches, or a remote that moved to another service, changes it', () => {
    const sig = snapshotSignature as unknown as (...a: unknown[]) => string;
    const same = ['key', 'main', [], [], undefined] as const;
    const before = sig(...same, ['origin'], { origin: 'github' });
    assert.notEqual(sig(...same, ['origin', 'upstream'], { origin: 'github' }), before, 'a remote was added');
    assert.notEqual(sig(...same, ['origin'], { origin: 'gitlab' }), before, 'origin points elsewhere');
  });
});
