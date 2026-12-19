import { after, afterEach, beforeEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { FlowHarness } from './flowHarness';
import { lines } from './helpers';
import { handleRepoMessage } from '../window/messages';
import type { FetchOptions } from '../git/git';
import type { PullInfo } from '../window/protocol';
import { PULL_CHOICE_KEY, freshness } from '../window/flows';

/**
 * A work repository with a server (a bare repository) and a second clone that plays the colleague who pushes. The
 * work repository starts on main with a.txt (30 lines) and b.txt, both pushed, so main tracks origin/main.
 *
 * Building that takes a dozen Git calls, which adds up over twenty tests, so it is done once and copied: the
 * repositories are small, and only the address of the server has to be told to the copies.
 */
let template: { work: string; server: string; colleague: string; dispose(): void } | undefined;

function buildTemplate() {
  const h = new FlowHarness();
  const server = mkdtempSync(path.join(tmpdir(), 'bonsai-server-'));
  const colleague = mkdtempSync(path.join(tmpdir(), 'bonsai-colleague-'));
  execFileSync('git', ['-C', server, 'init', '-q', '--bare', '-b', 'main']);
  h.t.git('remote', 'add', 'origin', server);
  h.t.write('a.txt', lines(30));
  h.t.write('b.txt', lines(30));
  h.t.commit('base');
  h.t.git('push', '-q', '-u', 'origin', 'main');
  execFileSync('git', ['clone', '-q', server, colleague], { stdio: 'ignore' });
  for (const [k, v] of [['user.email', 'colleague@example.com'], ['user.name', 'Colleague'], ['commit.gpgsign', 'false']]) {
    execFileSync('git', ['-C', colleague, 'config', k, v]);
  }
  return {
    work: h.t.dir, server, colleague,
    dispose() { h.dispose(); rmSync(server, { recursive: true, force: true }); rmSync(colleague, { recursive: true, force: true }); },
  };
}

after(() => template?.dispose());

class Setup {
  readonly h = new FlowHarness();
  readonly bare = mkdtempSync(path.join(tmpdir(), 'bonsai-server-'));
  readonly other = mkdtempSync(path.join(tmpdir(), 'bonsai-colleague-'));
  fetched: FetchOptions[] = [];

  constructor() {
    const { h } = this;
    template ??= buildTemplate();
    cpSync(template.work, h.t.dir, { recursive: true, force: true });
    cpSync(template.server, this.bare, { recursive: true, force: true });
    cpSync(template.colleague, this.other, { recursive: true, force: true });
    h.t.git('remote', 'set-url', 'origin', this.bare);
    this.colleague('remote', 'set-url', 'origin', this.bare);
    h.repo.state.remotes = [{ name: 'origin' }];
    void h.repo.status(); // the fake only learns the branch name now that there is a commit
    // What the Git extension's fetch does, with the options the flows pass
    h.repo.fetch = (async (o?: FetchOptions) => {
      this.fetched.push(o ?? {});
      h.t.git('fetch', '-q', ...(o?.all ? ['--all'] : o?.remote ? [o.remote] : []), ...(o?.prune ? ['--prune'] : []));
    }) as typeof h.repo.fetch;
  }

  server(...args: string[]) { return execFileSync('git', ['-C', this.bare, ...args], { encoding: 'utf8' }).trim(); }
  colleague(...args: string[]) { return execFileSync('git', ['-C', this.other, ...args], { encoding: 'utf8' }).trim(); }

  /** The colleague changes one line of a file and pushes. */
  upstream(file: string, line: number, text: string, message = `upstream ${file}`) {
    const rows = lines(30).split('\n');
    rows[line - 1] = text;
    writeFileSync(path.join(this.other, file), rows.join('\n'));
    this.colleague('commit', '-q', '-am', message);
    this.colleague('push', '-q', 'origin', 'main');
  }

  /** A local commit that changes one line of a file. */
  commitLocal(file: string, line: number, text: string, message: string) {
    this.local(file, line, text);
    this.h.t.commit(message);
  }

  /** A local change to one line of a file, not committed; `stage` also stages it. */
  local(file: string, line: number, text: string, stage = false) {
    const rows = lines(30).split('\n');
    rows[line - 1] = text;
    this.h.t.write(file, rows.join('\n'));
    if (stage) this.h.t.git('add', file);
  }

  fetch() { this.h.t.git('fetch', '-q', '--prune'); }
  stashes() { return this.h.t.git('stash', 'list').split('\n').filter(Boolean); }
  dispose() {
    this.h.dispose();
    rmSync(this.bare, { recursive: true, force: true });
    rmSync(this.other, { recursive: true, force: true });
  }
}

describe('what a pull would meet', () => {
  let s: Setup;
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('nothing local: only the number of new commits', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.fetch();
    assert.deepEqual(await s.h.svc.pullPreview('origin/main'), { behind: 1, changes: 0, overwritten: [] });
  });

  test('a local change in a file the upstream leaves alone is no problem', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('b.txt', 1, 'LOCAL');
    s.fetch();
    assert.deepEqual(await s.h.svc.pullPreview('origin/main'), { behind: 1, changes: 1, overwritten: [], reapplyConflicts: [] });
  });

  test('a change in a file the upstream changes, too, is named, and it comes back cleanly when the lines differ', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.fetch();
    assert.deepEqual(await s.h.svc.pullPreview('origin/main'), { behind: 1, changes: 1, overwritten: ['a.txt'], reapplyConflicts: [] });
  });

  test('the same line: the conflict is named in advance', async () => {
    s.upstream('a.txt', 1, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.local('b.txt', 5, 'ALSO LOCAL', true);
    s.fetch();
    const before = s.h.t.status();
    assert.deepEqual(await s.h.svc.pullPreview('origin/main'), { behind: 1, changes: 2, overwritten: ['a.txt'], reapplyConflicts: ['a.txt'] });
    assert.deepEqual(s.h.t.status(), before, 'looking changed nothing');
    assert.deepEqual(s.stashes(), [], 'and no stash was made');
  });

  test('nothing new upstream: nothing to look at', async () => {
    s.local('a.txt', 1, 'LOCAL');
    assert.deepEqual(await s.h.svc.pullPreview('origin/main'), { behind: 0, changes: 1, overwritten: [] });
  });

  test('during a conflict there is no stash to build, so no prediction rather than a wrong one', async () => {
    s.upstream('a.txt', 1, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.fetch();
    s.h.t.git('stash', '-q');
    s.h.t.tryGit('merge', 'origin/main');
    s.h.t.tryGit('stash', 'apply');
    assert.ok(s.h.t.status().some(l => l.startsWith('UU')), 'the setup has unmerged files');
    assert.equal((await s.h.svc.pullPreview('origin/main')).reapplyConflicts, undefined);
  });
});

describe('pull settings', () => {
  let s: Setup;
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('rebase only when the setting says plain true; the branch overrides the general setting', async () => {
    assert.equal(await s.h.svc.pullRebases('main'), false, 'unset');
    s.h.t.git('config', 'pull.rebase', 'true');
    assert.equal(await s.h.svc.pullRebases('main'), true);
    s.h.t.git('config', 'branch.main.rebase', 'false');
    assert.equal(await s.h.svc.pullRebases('main'), false, 'the branch wins');
    s.h.t.git('config', '--unset', 'branch.main.rebase');
    s.h.t.git('config', 'pull.rebase', 'merges');
    assert.equal(await s.h.svc.pullRebases('main'), false, 'merges and interactive are not offered as a plain rebase');
  });
});

describe('taking the upstream in', () => {
  let s: Setup;
  const leftovers = () => existsSync(path.join(s.h.t.dir, '.git', 'bonsai-rebase'));
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('a clean tree fast-forwards', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.fetch();
    assert.deepEqual(await s.h.svc.integrate('origin/main', { rebase: false, autostash: false }), { conflicted: false });
    assert.equal(s.h.t.git('log', '-1', '--format=%s').trim(), 'upstream a.txt');
  });

  test('with autostash the changes come back, staged ones staged, and no stash is left', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.local('b.txt', 3, 'STAGED', true);
    s.fetch();
    assert.deepEqual(await s.h.svc.integrate('origin/main', { rebase: false, autostash: true }), { conflicted: false });
    assert.deepEqual(s.h.t.status().sort(), [' M a.txt', 'M  b.txt']);
    assert.equal(s.h.t.git('show', ':b.txt').split('\n')[2], 'STAGED');
    assert.deepEqual(s.stashes(), []);
    assert.equal(leftovers(), false);
  });

  test('a file the upstream changed stays unstaged, so that nothing of the upstream is staged as a revert', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL', true);
    s.fetch();
    await s.h.svc.integrate('origin/main', { rebase: false, autostash: true });
    assert.deepEqual(s.h.t.status(), [' M a.txt']);
    assert.equal(s.h.t.git('show', ':a.txt').split('\n')[19], 'UP', 'the index is the new HEAD');
  });

  test('a stash that conflicts on the way back is a result: the output says so, the stash stays, the files are unmerged', async () => {
    s.upstream('a.txt', 1, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.fetch();
    const outcome = await s.h.svc.integrate('origin/main', { rebase: false, autostash: true });
    assert.equal(outcome.conflicted, true);
    assert.match(outcome.conflicted ? outcome.output : '', /stashed|conflicts/);
    assert.deepEqual(s.h.t.status(), ['UU a.txt']);
    assert.equal(s.stashes().length, 1, 'the way back is kept');
    assert.equal(leftovers(), false, 'nothing is waiting for the conflict to be resolved, so nothing is kept');
    assert.equal(await s.h.svc.mergeState(), undefined, 'and there is no running operation');
  });

  test('without autostash Git refuses, and says why', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.fetch();
    await assert.rejects(s.h.svc.integrate('origin/main', { rebase: false, autostash: false }), /overwritten/);
    assert.deepEqual(s.h.t.status(), [' M a.txt'], 'untouched');
  });

  test('a rebase takes local commits along, with the changes stashed and back again', async () => {
    s.h.t.commitFile('mine.txt', 'mine\n', 'local commit');
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.fetch();
    assert.deepEqual(await s.h.svc.integrate('origin/main', { rebase: true, autostash: true }), { conflicted: false });
    assert.equal(s.h.t.git('log', '--format=%s', '-2').trim(), 'local commit\nupstream a.txt', 'the local commit sits on top');
    assert.deepEqual(s.h.t.status(), [' M a.txt']);
  });

  test('a real merge conflict between commits stops as a running merge', async () => {
    s.commitLocal('a.txt', 2, 'MINE', 'local edit');
    s.upstream('a.txt', 2, 'THEIRS');
    s.fetch();
    const outcome = await s.h.svc.integrate('origin/main', { rebase: false, autostash: false });
    assert.equal(outcome.conflicted, true);
    assert.equal((await s.h.svc.mergeState())?.kind, 'merge');
  });

  test('nothing new: nothing happens, not even a stash', async () => {
    s.local('a.txt', 1, 'LOCAL');
    assert.deepEqual(await s.h.svc.integrate('origin/main', { rebase: false, autostash: true }), { conflicted: false });
    assert.deepEqual(s.h.t.status(), [' M a.txt']);
    assert.deepEqual(s.stashes(), []);
  });
});

describe('the pull in two steps', () => {
  let s: Setup;
  const prepare = () => handleRepoMessage({ type: 'pullPrepare' }, s.h.ctx);
  const info = () => s.h.posted.filter(m => m.type === 'pullInfo').map(m => (m as { info: PullInfo }).info);
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('step one fetches the upstream with prune and shows the dialog what it will meet', async () => {
    s.upstream('a.txt', 1, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    await prepare();
    assert.deepEqual(s.fetched, [{ remote: 'origin', prune: true }]);
    assert.deepEqual(info(), [{
      remotes: [{ name: 'origin', branches: ['main'] }], remote: 'origin', branch: 'main', into: 'main', rebase: false,
      behind: 1, changes: 1, overwritten: ['a.txt'], reapplyConflicts: ['a.txt'],
    }]);
    assert.deepEqual(s.h.t.status(), [' M a.txt'], 'and has not touched the working tree');
  });

  test('branches that are gone on the server are removed by the pull, which a plain pull does not do', async () => {
    s.h.t.git('push', '-q', 'origin', 'main:refs/heads/old');
    s.fetch();
    assert.equal(s.h.t.tryGit('rev-parse', '--verify', '-q', 'refs/remotes/origin/old').code, 0);
    s.server('branch', '-D', 'old');
    await prepare();
    assert.equal(s.h.t.tryGit('rev-parse', '--verify', '-q', 'refs/remotes/origin/old').code, 1);
  });

  test('a second pull right after the first does not fetch again, but one after the window does; the Fetch button always does', async () => {
    let now = 1_000_000;
    freshness.now = () => now;
    try {
      await prepare();
      await prepare();
      assert.equal(s.fetched.length, 1, 'the second dialog opens without waiting for the network');
      assert.equal(info().length, 2);

      now += freshness.windowMs - 1;
      await prepare();
      assert.equal(s.fetched.length, 1, 'still fresh');

      await handleRepoMessage({ type: 'fetch', remote: 'origin' }, s.h.ctx);
      assert.equal(s.fetched.length, 2, 'the button asks the server whatever happened before');
      now += freshness.windowMs - 1;
      await prepare();
      assert.equal(s.fetched.length, 2, 'and what it fetched counts as fresh');

      now += 2;
      await prepare();
      assert.equal(s.fetched.length, 3, 'after the window the pull fetches again');
    } finally {
      freshness.now = () => Date.now();
    }
  });

  test('a choice made while the remote is being fetched waits for that fetch, so two never run at once', async () => {
    let release = () => {};
    const slow = new Promise<void>(resolve => { release = resolve; });
    const fetch = s.h.repo.fetch;
    s.h.repo.fetch = (async (o?: FetchOptions) => { await slow; await (fetch as (x?: FetchOptions) => Promise<void>)(o); }) as typeof fetch;
    const both = Promise.all([prepare(), prepare()]);
    await new Promise(resolve => setTimeout(resolve, 200));
    release();
    await both;
    assert.equal(s.fetched.length, 1);
    assert.equal(info().length, 2, 'both get their answer');
  });

  test('another repository has its own freshness', async () => {
    await prepare();
    const other = new Setup();
    try {
      await handleRepoMessage({ type: 'pullPrepare' }, other.h.ctx);
      assert.equal(other.fetched.length, 1);
    } finally { other.dispose(); }
  });

  test('a detached HEAD, or a repository without a remote, gets a message and no dialog', async () => {
    s.h.t.git('checkout', '-q', '--detach');
    await s.h.repo.status();
    await prepare();
    s.h.t.git('checkout', '-q', 'main');
    await s.h.repo.status();
    s.h.repo.state.remotes = [];
    await prepare();
    assert.equal(s.h.ui.errors.length, 2);
    assert.match(s.h.ui.errors[0], /No branch is checked out/);
    assert.match(s.h.ui.errors[1], /no remote/);
    assert.deepEqual(info(), []);
    assert.deepEqual(s.fetched, [], 'nothing was fetched');
  });

  test('an upstream that was deleted on the server is named in the dialog, which starts on its remote with no branch', async () => {
    s.h.t.git('push', '-q', '-u', 'origin', 'main:refs/heads/feat');
    s.h.t.git('checkout', '-q', '-b', 'feat', '--track', 'origin/feat');
    s.server('branch', '-D', 'feat');
    s.h.repo.state.HEAD = { name: 'feat' };
    await prepare();
    assert.deepEqual(s.h.ui.errors, []);
    assert.deepEqual(info().map(i => [i.remote, i.branch, i.gone, i.behind]), [['origin', undefined, 'origin/feat', undefined]]);
  });

});

describe('the pull dialog remembers what was ticked', () => {
  let s: Setup;
  const prepare = () => handleRepoMessage({ type: 'pullPrepare' }, s.h.ctx);
  const infos = () => s.h.posted.filter(m => m.type === 'pullInfo').map(m => (m as { info: PullInfo }).info);
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('a stored value that is not two booleans is ignored', async () => {
    s.h.memory.set(PULL_CHOICE_KEY, { rebase: 'yes' });
    await prepare();
    assert.equal('last' in infos()[0], false);
  });
});

describe('fetching', () => {
  let s: Setup;
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('without a remote from all of them, with one from that one; both prune', async () => {
    await handleRepoMessage({ type: 'fetch' }, s.h.ctx);
    await handleRepoMessage({ type: 'fetch', remote: 'origin' }, s.h.ctx);
    assert.deepEqual(s.fetched, [{ all: true, prune: true }, { remote: 'origin', prune: true }]);
    assert.equal(s.h.apiCalls, 2, 'through the Git extension, like the old button');
  });
});
