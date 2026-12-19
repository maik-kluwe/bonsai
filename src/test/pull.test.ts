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
import { PULL_CHOICE_KEY, runPull } from '../window/flows';
import { Prompts } from '../window/prompts';
import { sanitizePullAnswer, type ToWebview } from '../window/protocol';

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

describe('the pull as one flow', () => {
  let s: Setup;
  const ui = () => s.h.ui;
  const pull = (ref?: string) => runPull(s.h.ctx, { ref });
  /** What the dialog shows when it opens, and no more: the user leaves it again. */
  const look = async (ref?: string) => {
    const keep = ui().pullAnswer;
    ui().pullAnswer = () => undefined;
    try { await pull(ref); } finally { ui().pullAnswer = keep; }
  };
  const head = () => s.h.t.git('rev-parse', 'HEAD').trim();
  const asking = (r: { remote: string; branch?: string }) => ({ pull: { remote: r.remote, branch: r.branch ?? '', rebase: false, stash: false } });
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('opening the dialog fetches nothing: it shows what the last fetch left, and the server\'s news is not in it', async () => {
    s.upstream('a.txt', 1, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    const before = head();
    await look();
    assert.deepEqual(s.fetched, [], 'no fetch');
    assert.deepEqual(ui().pullInfos, [{
      remotes: [{ name: 'origin', branches: ['main'] }], remote: 'origin', branch: 'main', into: 'main', rebase: false,
      behind: 0, changes: 1, overwritten: [],
    }]);
    assert.deepEqual(ui().pullUpdates, [false]);
    assert.equal(head(), before);
    assert.deepEqual(s.h.t.status(), [' M a.txt'], 'and the working tree is untouched');
  });

  test('what the user fetched himself is what the dialog shows, with what it will meet', async () => {
    s.upstream('a.txt', 1, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    s.fetch();
    await look();
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(ui().pullInfos, [{
      remotes: [{ name: 'origin', branches: ['main'] }], remote: 'origin', branch: 'main', into: 'main', rebase: false,
      behind: 1, changes: 1, overwritten: ['a.txt'], reapplyConflicts: ['a.txt'],
    }]);
    assert.deepEqual(s.h.t.status(), [' M a.txt'], 'looking changed nothing');
  });

  test('Pull itself fetches the remote, once and with prune, and takes in what the dialog did not know of', async () => {
    s.upstream('a.txt', 20, 'UP');
    await pull();
    assert.equal(ui().pullInfos[0].behind, 0, 'the dialog did not know');
    assert.deepEqual(s.fetched, [{ remote: 'origin', prune: true }]);
    assert.equal(s.h.t.git('log', '-1', '--format=%s').trim(), 'upstream a.txt');
    assert.deepEqual(ui().errors, []);
    assert.equal(s.h.apiCalls, 1, 'the fetch goes through the Git extension, like the Fetch button');
  });

  test('the fetch of the pull prunes what is gone on the server, which a plain pull does not do', async () => {
    s.h.t.git('push', '-q', 'origin', 'main:refs/heads/old');
    s.fetch();
    s.server('branch', '-D', 'old');
    await look();
    assert.deepEqual(ui().pullInfos[0].remotes[0].branches.sort(), ['main', 'old'], 'the dialog has not heard of it yet');
    await pull();
    assert.equal(s.h.t.tryGit('rev-parse', '--verify', '-q', 'refs/remotes/origin/old').code, 1);
  });

  test('a cancelled dialog does nothing: no fetch, nothing remembered, no message', async () => {
    s.upstream('a.txt', 20, 'UP');
    await look();
    assert.deepEqual(s.fetched, []);
    assert.equal(s.h.memory.has(PULL_CHOICE_KEY), false);
    assert.deepEqual(ui().errors, []);
    assert.equal(s.h.apiCalls, 0);
  });

  test('another remote branch chosen in the dialog is read from the refs again and asked anew, without a fetch; the boxes are the dialog\'s', async () => {
    s.h.t.git('push', '-q', 'origin', 'main:refs/heads/dev');
    s.fetch();
    const answers = [{ choose: { remote: 'origin', branch: 'dev' } }, { choose: { remote: 'origin' } }, undefined];
    ui().pullAnswer = () => answers.shift();
    await pull();
    assert.deepEqual(s.fetched, []);
    assert.deepEqual(ui().pullUpdates, [false, true, true], 'the second and third look are the same dialog, asked again');
    assert.deepEqual(ui().pullInfos.map(i => [i.remote, i.branch, i.into, i.behind]), [['origin', 'main', 'main', 0], ['origin', 'dev', 'main', 0], ['origin', undefined, 'main', undefined]]);
    assert.deepEqual(ui().pullInfos[1].remotes[0].branches.sort(), ['dev', 'main']);
    assert.deepEqual(ui().errors, []);
  });

  test('a choice that cannot be read is told to the user and asked again as failed, with the choice kept; the dialog stays usable', async () => {
    const answers: (object | undefined)[] = [{ choose: { remote: 'origin', branch: 'nope' } }, { choose: { remote: 'ghost' } }, { choose: { remote: 'origin', branch: 'main' } }, undefined];
    ui().pullAnswer = () => answers.shift() as never;
    await pull();
    assert.equal(ui().errors.length, 2, 'once for each');
    assert.match(ui().errors[0], /origin\/nope/);
    assert.deepEqual(ui().pullInfos.map(i => [i.remote, i.branch, i.failed, i.behind]), [
      ['origin', 'main', undefined, 0], ['origin', 'nope', true, undefined], ['ghost', undefined, true, undefined], ['origin', 'main', undefined, 0],
    ]);
    assert.deepEqual(ui().pullInfos[1].remotes, ui().pullInfos[0].remotes, 'the lists are still the dialog\'s');
  });

  test('the dialog stays pulling into the branch it opened for: another one checked out meanwhile gets a message, no fetch, and nothing is touched', async () => {
    s.upstream('a.txt', 3, 'from the colleague');
    const before = head();
    ui().pullAnswer = info => { s.h.t.git('checkout', '-q', '-b', 'other'); return asking(info); };
    await pull();
    assert.equal(ui().errors.length, 1);
    assert.match(ui().errors[0], /main/);
    assert.deepEqual(s.fetched, []);
    assert.equal(head(), before);
    assert.equal(s.h.memory.has(PULL_CHOICE_KEY), false);
  });

  test('the answer of the dialog is not trusted: a remote this repository does not have is not fetched', async () => {
    ui().pullAnswer = () => ({ pull: { remote: '--upload-pack=x', branch: 'main', rebase: false, stash: false } });
    await pull();
    assert.equal(ui().errors.length, 1);
    assert.deepEqual(s.fetched, []);
    assert.equal(s.h.apiCalls, 0);
  });

  test('a remote branch that is gone on the server by the time of the pull: the fetch prunes it, the pull says so and takes nothing', async () => {
    s.h.t.git('push', '-q', 'origin', 'main:refs/heads/old');
    s.fetch();
    s.server('branch', '-D', 'old');
    const before = head();
    ui().pullAnswer = () => asking({ remote: 'origin', branch: 'old' });
    await pull();
    assert.deepEqual(ui().errors, [`The remote branch "origin/old" no longer exists.`]);
    assert.deepEqual(s.fetched, [{ remote: 'origin', prune: true }]);
    assert.equal(head(), before);
    assert.equal(s.h.memory.has(PULL_CHOICE_KEY), false, 'nothing was pulled, so nothing is remembered');
  });

  test('a dialog opened before the fetch warned of nothing: Git refuses the merge with its reason, and the local change is where it was', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    await assert.rejects(pull(), /overwritten/);
    assert.equal(ui().pullInfos[0].behind, 0, 'what the dialog knew');
    assert.deepEqual(s.fetched, [{ remote: 'origin', prune: true }]);
    assert.deepEqual(s.h.t.status(), [' M a.txt']);
    assert.deepEqual(s.stashes(), []);
  });

  test('with the stash box ticked the pull fetches, merges and gives the local change back; the boxes are remembered', async () => {
    s.upstream('a.txt', 20, 'UP');
    s.local('a.txt', 1, 'LOCAL');
    ui().pullAnswer = () => ({ pull: { remote: 'origin', branch: 'main', rebase: false, stash: true } });
    await pull();
    assert.deepEqual(ui().errors, []);
    assert.equal(s.h.t.git('log', '-1', '--format=%s').trim(), 'upstream a.txt');
    assert.deepEqual(s.h.t.status(), [' M a.txt']);
    assert.deepEqual(s.stashes(), []);
    assert.deepEqual(s.h.memory.get(PULL_CHOICE_KEY), { rebase: false, stash: true });
    await look();
    assert.deepEqual(ui().pullInfos.at(-1)!.last, { rebase: false, stash: true }, 'offered again next time');
  });

  test('a stored value that is not two booleans is ignored', async () => {
    s.h.memory.set(PULL_CHOICE_KEY, { rebase: 'yes' });
    await look();
    assert.equal('last' in ui().pullInfos[0], false);
  });

  test('the rebase box starts as the Git settings say', async () => {
    s.h.t.git('config', 'pull.rebase', 'true');
    await look();
    assert.equal(ui().pullInfos[0].rebase, true);
  });

  test('"Pull into" starts the dialog on that branch, from the refs as they are', async () => {
    s.h.t.git('push', '-q', 'origin', 'main:refs/heads/dev');
    s.fetch();
    await look('origin/dev');
    assert.deepEqual(ui().pullInfos.map(i => [i.remote, i.branch, i.into]), [['origin', 'dev', 'main']]);
    assert.deepEqual(s.fetched, []);
    await look('origin/nowhere');
    assert.equal(ui().errors.length, 1);
    assert.equal(ui().pullInfos.length, 1, 'no dialog for a branch that is not there');
  });

  test('a detached HEAD, or a repository without a remote, gets a message and no dialog', async () => {
    s.h.t.git('checkout', '-q', '--detach');
    await s.h.repo.status();
    await pull();
    s.h.t.git('checkout', '-q', 'main');
    await s.h.repo.status();
    s.h.repo.state.remotes = [];
    await pull();
    assert.equal(ui().errors.length, 2);
    assert.match(ui().errors[0], /No branch is checked out/);
    assert.match(ui().errors[1], /no remote/);
    assert.deepEqual(ui().pullInfos, []);
    assert.deepEqual(s.fetched, [], 'nothing was fetched');
  });

  test('a branch whose upstream is gone from the refs starts on its remote with no branch and names it; one the server deleted since the last fetch looks as before, and the pull says so', async () => {
    s.h.t.git('push', '-q', '-u', 'origin', 'main:refs/heads/feat');
    s.h.t.git('checkout', '-q', '-b', 'feat', '--track', 'origin/feat');
    s.server('branch', '-D', 'feat');
    await s.h.repo.status();
    await look();
    assert.deepEqual(ui().pullInfos.map(i => [i.remote, i.branch, i.gone]), [['origin', 'feat', undefined]], 'the last fetch still has it');
    ui().pullAnswer = info => asking(info);
    await pull();
    assert.match(ui().errors[0], /origin\/feat.*no longer exists/);

    s.fetch(); // the user's own fetch prunes it
    await look();
    assert.deepEqual(ui().errors.length, 1);
    assert.deepEqual(ui().pullInfos.at(-1)!, {
      remotes: [{ name: 'origin', branches: ['main'] }], remote: 'origin', gone: 'origin/feat', into: 'feat', rebase: false,
    });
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

describe('the question of a pull in Prompts', () => {
  let s: Setup;
  const prompts = () => {
    const asked: Extract<ToWebview, { type: 'ask' }>[] = [];
    return { p: new Prompts(m => asked.push(m as (typeof asked)[number])), asked };
  };
  const info = { remotes: [{ name: 'origin', branches: ['main'] }], remote: 'origin', branch: 'main', into: 'main', rebase: false };
  beforeEach(() => { s = new Setup(); });
  afterEach(() => s.dispose());

  test('is answered with what the dialog decided; anything that is no such answer, a cancel or a late answer is no answer', async () => {
    const { p, asked } = prompts();
    const pullAnswer = { pull: { remote: 'origin', branch: 'main', rebase: true, stash: false } };
    let q = p.ui.pull(info);
    assert.deepEqual(asked[0].question, { kind: 'pull', info });
    p.answer(asked[0].id, pullAnswer);
    assert.deepEqual(await q, pullAnswer);

    q = p.ui.pull(info, true);
    assert.deepEqual(asked[1].question, { kind: 'pull', info, update: true });
    p.answer(asked[1].id, { choose: { remote: 'origin' } });
    assert.deepEqual(await q, { choose: { remote: 'origin' } });

    for (const wrong of [[0], 'main', { pull: { remote: 'origin', branch: 'main', rebase: 'yes', stash: false } }, { pull: { remote: '', branch: 'main', rebase: true, stash: true } }, { choose: {} }, { other: 1 }]) {
      q = p.ui.pull(info);
      p.answer(asked.at(-1)!.id, wrong as never);
      assert.equal(await q, undefined, JSON.stringify(wrong));
    }
    q = p.ui.pull(info); p.answer(asked.at(-1)!.id);
    assert.equal(await q, undefined, 'cancelled');
    q = p.ui.pull(info);
    p.cancel();
    assert.equal(await q, undefined, 'the repository was switched, or the page loads anew');
  });

  test('sanitizePullAnswer keeps the known fields only', () => {
    assert.deepEqual(sanitizePullAnswer({ pull: { remote: 'o', branch: 'b', rebase: false, stash: true, extra: 1 }, more: 2 }), { pull: { remote: 'o', branch: 'b', rebase: false, stash: true } });
    assert.deepEqual(sanitizePullAnswer({ choose: { remote: 'o', branch: 'b', extra: 1 } }), { choose: { remote: 'o', branch: 'b' } });
    assert.deepEqual(sanitizePullAnswer({ choose: { remote: 'o', branch: '' } }), { choose: { remote: 'o' } });
    assert.equal(sanitizePullAnswer(null), undefined);
    assert.equal(sanitizePullAnswer([1]), undefined);
  });

  test('the whole conversation: the dialog chooses another branch, the host asks again without fetching, the dialog pulls, and the host fetches', async () => {
    s.h.t.git('push', '-q', 'origin', 'main:refs/heads/dev');
    s.fetch();
    s.upstream('a.txt', 20, 'UP');
    const { p, asked } = prompts();
    const ctx = { ...s.h.ctx, ui: Object.assign(s.h.ui, p.ui) };
    const flow = runPull(ctx);
    await until(() => asked.length === 1);
    assert.equal((asked[0].question as { info: { branch: string } }).info.branch, 'main');
    assert.deepEqual(s.fetched, [], 'the question is there and nothing was fetched');
    p.answer(asked[0].id, { choose: { remote: 'origin', branch: 'dev' } });
    await until(() => asked.length === 2);
    assert.equal((asked[1].question as { update?: boolean }).update, true);
    assert.equal((asked[1].question as { info: { branch: string } }).info.branch, 'dev');
    assert.deepEqual(s.fetched, []);
    p.answer(asked[1].id, { pull: { remote: 'origin', branch: 'main', rebase: false, stash: false } });
    await flow;
    assert.deepEqual(s.fetched, [{ remote: 'origin', prune: true }]);
    assert.equal(s.h.t.git('log', '-1', '--format=%s').trim(), 'upstream a.txt');
  });

  test('a second pull replaces the first: the first gives up and fetches nothing', async () => {
    const { p, asked } = prompts();
    const ctx = { ...s.h.ctx, ui: Object.assign(s.h.ui, p.ui) };
    const first = runPull(ctx);
    await until(() => asked.length === 1);
    const second = runPull(ctx);
    await until(() => asked.length === 2);
    await first;
    p.answer(asked[0].id, { pull: { remote: 'origin', branch: 'main', rebase: false, stash: false } }); // late
    assert.deepEqual(s.fetched, []);
    p.answer(asked[1].id);
    await second;
    assert.deepEqual(s.fetched, []);
  });
});

async function until(done: () => boolean) {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(done(), 'in time');
}
