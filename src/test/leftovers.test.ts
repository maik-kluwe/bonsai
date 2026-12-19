import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';
import { Leftovers, type LeftoversHost } from '../git/leftovers';
import { TestRepo } from './helpers';

const repos: TestRepo[] = [];
afterEach(() => { while (repos.length) repos.pop()!.dispose(); });

/** A repo with a staged change to a.txt and an unstaged one to b.txt, and a Leftovers over it. */
function setup(flags: { rebaseRunning?: boolean; operationOpen?: boolean; unmerged?: boolean } = {}) {
  const r = new TestRepo();
  repos.push(r);
  r.commitFile('a.txt', 'a\n');
  r.commitFile('b.txt', 'b\n');
  const host: LeftoversHost = {
    root: r.dir,
    run: (args, stdin, okCodes) => r.svc.run(args, stdin, okCodes),
    rebaseRunning: async () => !!flags.rebaseRunning,
    operationOpen: async () => !!flags.operationOpen,
    hasUnmerged: async () => !!flags.unmerged,
  };
  const dir = path.join(r.dir, '.git', 'bonsai-rebase');
  const stage = () => { r.write('a.txt', 'A\n'); r.git('add', 'a.txt'); r.write('b.txt', 'B\n'); };
  const staged = () => r.git('diff', '--cached', '--name-only').trim();
  const unstage = () => r.git('reset', '-q');
  return { r, leftovers: new Leftovers(host), flags, dir, stage, staged, unstage };
}

describe('Leftovers', () => {
  test('begin without autostash and plan leaves nothing; with plan it makes the directory and returns it', async () => {
    const s = setup();
    assert.equal(await s.leftovers.begin('rebase', { autostash: false }), undefined);
    assert.equal(existsSync(s.dir), false);
    assert.equal(path.resolve(await s.leftovers.begin('rebase', { autostash: false, plan: true }) ?? ''), s.dir);
    assert.equal(existsSync(s.dir), true);
  });

  test('begin clears the leftovers of an earlier run, but refuses while a rebase runs and keeps its files', async () => {
    const s = setup();
    await s.leftovers.begin('rebase', { autostash: false, plan: true });
    await s.leftovers.begin('merge', { autostash: false });
    assert.equal(existsSync(s.dir), false);
    await s.leftovers.begin('rebase', { autostash: false, plan: true });
    s.flags.rebaseRunning = true;
    await assert.rejects(s.leftovers.begin('rebase', { autostash: false }), /rebase/i);
    assert.equal(existsSync(s.dir), true);
  });

  test('the note holds the operation, HEAD and the staged entries, only when something is staged', async () => {
    const s = setup();
    await s.leftovers.begin('merge', { autostash: true });
    assert.equal(existsSync(s.dir), false, 'nothing staged, nothing noted');
    s.stage();
    await s.leftovers.begin('merge', { autostash: true });
    const note = JSON.parse(readFileSync(path.join(s.dir, 'staged.json'), 'utf8'));
    assert.equal(note.op, 'merge');
    assert.equal(note.head, s.r.git('rev-parse', 'HEAD').trim());
    assert.deepEqual(note.entries.map((e: { path: string }) => e.path), ['a.txt']);
  });

  test('end stages the noted files again and removes the directory', async () => {
    const s = setup();
    s.stage();
    await s.leftovers.begin('rebase', { autostash: true });
    s.unstage(); // what the autostash does
    assert.equal(s.staged(), '');
    const outcome = { conflicted: false };
    assert.equal(await s.leftovers.end(outcome, 'rebase'), outcome);
    assert.equal(s.staged(), 'a.txt');
    assert.equal(existsSync(s.dir), false);
  });

  test('end keeps everything while the operation waits, restores once nothing waits any more', async () => {
    const s = setup({ operationOpen: true });
    s.stage();
    await s.leftovers.begin('rebase', { autostash: true });
    s.unstage();
    await s.leftovers.end({ conflicted: true }, 'rebase');
    await s.leftovers.end({ conflicted: false, stopped: 'hook said no' }, 'rebase');
    assert.equal(s.staged(), '');
    assert.equal(existsSync(path.join(s.dir, 'staged.json')), true);
    s.flags.operationOpen = false; // conflicts of the stash after the end of the operation
    await s.leftovers.end({ conflicted: true }, 'rebase');
    assert.equal(s.staged(), 'a.txt');
    assert.equal(existsSync(s.dir), false);
  });

  test('end leaves the note of another operation alone, and still clears', async () => {
    const s = setup();
    s.stage();
    await s.leftovers.begin('merge', { autostash: true });
    s.unstage();
    await s.leftovers.end({ conflicted: false }, 'rebase');
    assert.equal(s.staged(), '');
    assert.equal(existsSync(s.dir), false);
  });

  test('end with a rev takes the note only if HEAD was there; an unmerged file stops the restore', async () => {
    const s = setup();
    s.stage();
    await s.leftovers.begin('rebase', { autostash: true });
    s.unstage();
    const other = s.r.git('rev-parse', 'HEAD~1').trim();
    s.r.git('update-ref', 'ORIG_HEAD', other);
    await s.leftovers.end({ conflicted: false }, 'rebase', 'ORIG_HEAD');
    assert.equal(s.staged(), '', 'a note made at another commit is not ours');

    s.stage();
    await s.leftovers.begin('rebase', { autostash: true });
    s.unstage();
    s.r.git('update-ref', 'ORIG_HEAD', 'HEAD');
    s.flags.unmerged = true;
    await s.leftovers.end({ conflicted: false }, 'rebase', 'ORIG_HEAD');
    assert.equal(s.staged(), '');

    s.flags.unmerged = false;
    s.stage();
    await s.leftovers.begin('rebase', { autostash: true });
    s.unstage();
    await s.leftovers.end({ conflicted: false }, 'rebase', 'ORIG_HEAD');
    assert.equal(s.staged(), 'a.txt');
  });

  test('failedToStart clears the directory unless a rebase runs', async () => {
    const s = setup();
    await s.leftovers.begin('rebase', { autostash: false, plan: true });
    s.flags.rebaseRunning = true;
    await s.leftovers.failedToStart();
    assert.equal(existsSync(s.dir), true);
    s.flags.rebaseRunning = false;
    await s.leftovers.failedToStart();
    assert.equal(existsSync(s.dir), false);
  });

  test('afterAbort restores from HEAD for a merge and ORIG_HEAD for a rebase', async () => {
    const s = setup();
    s.stage();
    await s.leftovers.begin('merge', { autostash: true });
    s.unstage();
    await s.leftovers.afterAbort('merge');
    assert.equal(s.staged(), 'a.txt');
    assert.equal(existsSync(s.dir), false);

    s.unstage();
    await s.leftovers.begin('rebase', { autostash: false });
    s.stage();
    await s.leftovers.begin('rebase', { autostash: true });
    s.unstage();
    s.r.git('update-ref', 'ORIG_HEAD', 'HEAD~1');
    await s.leftovers.afterAbort('rebase');
    assert.equal(s.staged(), '', 'ORIG_HEAD is not where the note was made');
    assert.equal(existsSync(s.dir), false);
  });

  test('afterCommit waits for a running operation; after a merge commit it restores', async () => {
    const s = setup({ operationOpen: true });
    s.stage();
    await s.leftovers.begin('merge', { autostash: true });
    s.unstage();
    await s.leftovers.afterCommit();
    assert.equal(existsSync(s.dir), true, 'the note belongs to the operation that waits');
    s.flags.operationOpen = false;
    await s.leftovers.afterCommit(); // HEAD is no merge commit of the noted HEAD: the note goes unused
    assert.equal(s.staged(), '');
    assert.equal(existsSync(s.dir), false);
  });
});
