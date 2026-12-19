/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import type { ToHost, ToWebview } from '../window/protocol';
import type { Surface } from '../window/routing';
import { Emitter, fakeContext, fakeGit, fakeWindow, inScm } from './fakeVscode';

// Adding and closing repositories from the list of the refs: the real controller.ts against the fake of vscode
// (fakeVscode.ts) and two FakeRepos over real temporary repositories. What `git.close` and `openRepository` do in the real
// Git extension is taken from its source (extensions/git of VS Code 1.151, Model.openRepository and CommandCenter.close); here the fake plays them.

const { BonsaiController } = require('../window/controller') as typeof import('../window/controller');
const { Dispatcher } = require('../window/dispatch') as typeof import('../window/dispatch');
const { FlowHarness } = require('./flowHarness') as typeof import('./flowHarness');

class FakeSurface implements Surface {
  readonly got: ToWebview[] = [];
  constructor(readonly kind: Surface['kind'], public visible = true) {}
  post(msg: ToWebview) { this.got.push(msg); }
  setTitle() {}
  types() { return this.got.map(m => m.type); }
  last<T extends ToWebview['type']>(type: T) { return this.got.filter(m => m.type === type).at(-1) as Extract<ToWebview, { type: T }> | undefined; }
}

// How many reads and messages are running: a repository may only go once Git is done with it
let running = 0;
for (const [proto, name] of [[BonsaiController.prototype, 'load'], [Dispatcher.prototype, 'receive']] as const) {
  const orig = (proto as any)[name];
  (proto as any)[name] = async function (this: unknown, ...args: unknown[]) {
    running++;
    try { return await orig.apply(this, args); } finally { running--; }
  };
}

async function until(what: string, cond: () => boolean): Promise<void> {
  const end = Date.now() + 15000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

/** Waits until no read and no message is running. */
async function settle(): Promise<void> {
  let quiet = 0;
  const end = Date.now() + 15000;
  while (quiet < 3) {
    await new Promise(r => setTimeout(r, 15));
    quiet = running ? 0 : quiet + 1;
    if (Date.now() > end) throw new Error('the controller did not settle');
  }
}

type Harness = InstanceType<typeof FlowHarness>;

/**
 * A (shown, in Source Control) and B (open too), or with `open: false` B only exists on disk and is opened by the folder
 * dialog. The Git extension is played: `openRepository` lists B, `git.close` takes a repository out of the list and tells.
 */
function setup(o: { open?: boolean } = {}) {
  const a = new FlowHarness(), b = new FlowHarness();
  a.t.commitFile('f.txt', 'a\n', 'A: base');
  b.t.commitFile('f.txt', 'b\n', 'B: base');
  inScm(a.repo as any, true);
  inScm(b.repo as any, false);
  const repos: any[] = o.open === false ? [a.repo] : [a.repo, b.repo];
  const opened = new Emitter<unknown>(), closed = new Emitter<unknown>();
  /** The folders that were handed to the API, and what it answers: the repository of that folder, if it lists one. */
  const asked: string[] = [];
  let answer: (folder: { fsPath: string }) => Promise<unknown> = async folder => {
    if (!repos.includes(b.repo)) { repos.push(b.repo); opened.fire(b.repo); }
    return folder.fsPath === b.t.dir ? b.repo : null;
  };
  const git = fakeGit(repos, opened, closed, folder => { asked.push(folder.fsPath); return answer(folder); });
  fakeWindow.handlers.set('git.close', (uri: { fsPath: string }) => {
    const i = repos.findIndex(r => r.rootUri.fsPath === uri.fsPath);
    if (i < 0) throw new Error('git.close: no such repository');
    const [gone] = repos.splice(i, 1);
    closed.fire(gone);
  });
  const controller = new BonsaiController(fakeContext(), git);
  const refs = new FakeSurface('refs');
  controller.attach(refs);
  const send = (m: ToHost, from: Surface = refs) => controller.receive(m, from);
  return { a, b, repos, controller, refs, send, asked, answer: (f: typeof answer) => { answer = f; } };
}

let live: { controller: InstanceType<typeof BonsaiController>; harnesses: Harness[] } | undefined;
async function use(s: ReturnType<typeof setup>) {
  live = { controller: s.controller, harnesses: [s.a, s.b] };
  s.send({ type: 'ready' });
  await until('data', () => !!s.refs.last('refsData'));
  await settle();
  return s;
}

afterEach(async () => {
  fakeWindow.openDialog = undefined; fakeWindow.warning = undefined; fakeWindow.error = undefined;
  fakeWindow.openDialogs.length = 0; fakeWindow.warnings.length = 0; fakeWindow.executed.length = 0; fakeWindow.handlers.clear();
  if (!live) return;
  const { controller, harnesses } = live;
  live = undefined;
  controller.dispose();
  const end = Date.now() + 15000;
  let quiet = 0;
  while (quiet < 3 && Date.now() < end) {
    await new Promise(r => setTimeout(r, 15));
    (controller as any).prompts.cancel();
    quiet = running ? 0 : quiet + 1;
  }
  for (const h of harnesses) h.dispose();
});

const shown = (s: ReturnType<typeof setup>) => s.refs.last('repos')?.selected;

describe('Add repository', () => {
  test('asks for a folder, opens the repository there through the Git API and shows it', async () => {
    const s = await use(setup({ open: false }));
    assert.deepEqual(s.refs.last('repos')?.repos.map(r => r.root), [s.a.t.dir]);
    fakeWindow.openDialog = () => [{ fsPath: s.b.t.dir }];
    s.send({ type: 'addRepo' });
    await until('B shown', () => shown(s) === s.b.t.dir);
    assert.deepEqual(s.asked, [s.b.t.dir]);
    assert.deepEqual(s.refs.last('repos')?.repos.map(r => r.root), [s.a.t.dir, s.b.t.dir], 'listed in the menu');
    const options = fakeWindow.openDialogs[0] as any;
    assert.deepEqual([options.canSelectFolders, options.canSelectFiles, options.canSelectMany], [true, false, false]);
    assert.equal(options.defaultUri.fsPath, path.dirname(s.a.t.dir), 'starts next to the repository shown');
    await until('the refs of B', () => s.refs.last('refsData')?.root === s.b.t.dir);
    assert.deepEqual(fakeWindow.warnings, []);
  });

  test('a folder inside a repository shows that repository (the API hands out the one above)', async () => {
    const s = await use(setup({ open: false }));
    s.answer(async () => { s.repos.push(s.b.repo); return s.b.repo; });
    fakeWindow.openDialog = () => [{ fsPath: path.join(s.b.t.dir, 'sub', 'folder') }];
    s.send({ type: 'addRepo' });
    await until('B shown', () => shown(s) === s.b.t.dir);
  });

  test('a folder that is no repository says so, changes nothing and does not crash', async () => {
    const s = await use(setup({ open: false }));
    fakeWindow.openDialog = () => [{ fsPath: path.join(path.dirname(s.a.t.dir), 'plain-folder') }];
    s.answer(async () => null);
    const before = s.refs.got.length;
    s.send({ type: 'addRepo' });
    await until('the message', () => fakeWindow.warnings.length > 0);
    await settle();
    assert.match(fakeWindow.warnings[0].message, /No Git repository found in ".*plain-folder"/);
    assert.equal(shown(s), s.a.t.dir);
    assert.deepEqual(s.refs.got.slice(before).filter(m => m.type === 'repos'), [], 'the list stays as it was');
  });

  test('a repository the API reports but does not list is no repository to show', async () => {
    const s = await use(setup({ open: false }));
    fakeWindow.openDialog = () => [{ fsPath: s.b.t.dir }];
    s.answer(async () => s.b.repo); // opened, yet gone from the list again
    s.send({ type: 'addRepo' });
    await until('the message', () => fakeWindow.warnings.length > 0);
    await settle();
    assert.equal(shown(s), s.a.t.dir, 'still A, not an empty view');
  });

  test('an error of the API reaches the user as an error message', async () => {
    const s = await use(setup({ open: false }));
    const errors: string[] = [];
    fakeWindow.error = m => errors.push(m);
    fakeWindow.openDialog = () => [{ fsPath: s.b.t.dir }];
    s.answer(async () => { throw new Error('dubious ownership'); });
    s.send({ type: 'addRepo' });
    await until('the error', () => errors.length > 0);
    assert.match(errors[0], /The repository could not be opened: dubious ownership/);
    assert.equal(shown(s), s.a.t.dir);
  });

  test('cancelling the dialog does nothing', async () => {
    const s = await use(setup({ open: false }));
    fakeWindow.openDialog = () => undefined;
    s.send({ type: 'addRepo' });
    await until('the dialog', () => fakeWindow.openDialogs.length > 0);
    await settle();
    assert.deepEqual([s.asked, fakeWindow.warnings, shown(s)], [[], [], s.a.t.dir]);
  });
});

describe('Close repository', () => {
  test('without changes it closes at once, without a question, through git.close with the root of the repository', async () => {
    const s = await use(setup());
    s.send({ type: 'closeRepo', root: s.b.t.dir }); // B is not the one shown
    await until('B gone', () => s.repos.length === 1);
    assert.deepEqual(fakeWindow.warnings, [], 'no question');
    const call = fakeWindow.executed.find(c => c.command === 'git.close');
    assert.equal((call?.args[0] as any).fsPath, s.b.t.dir, 'the Uri of the root is the argument');
    assert.equal(call?.args.length, 1);
    await until('the list without B', () => s.refs.last('repos')?.repos.length === 1);
    assert.equal(shown(s), s.a.t.dir, 'A stays shown');
    assert.ok(s.b.t.git('rev-parse', '--git-dir'), 'the folder and its repository are untouched on disk');
  });

  test('closing the repository shown shows another one, and the last one leaves an empty view', async () => {
    const s = await use(setup());
    s.send({ type: 'closeRepo', root: s.a.t.dir });
    await until('B shown', () => shown(s) === s.b.t.dir);
    await until('the refs of B', () => s.refs.last('refsData')?.root === s.b.t.dir);
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('no repository', () => s.refs.last('repos')?.repos.length === 0);
    await until('empty data', () => s.refs.last('refsData')?.refs.length === 0);
    assert.equal(shown(s), undefined);
    // and a repository added afterwards is shown
    s.repos.length = 0;
    fakeWindow.openDialog = () => [{ fsPath: s.a.t.dir }];
    s.answer(async () => { s.repos.push(s.a.repo); return s.a.repo; });
    s.send({ type: 'addRepo' });
    await until('A again', () => shown(s) === s.a.t.dir);
  });

  test('with changes it asks first: declined it stays open, confirmed it closes', async () => {
    const s = await use(setup());
    s.b.t.write('f.txt', 'changed\n');
    await s.b.repo.status();
    fakeWindow.warning = () => undefined; // dismissed
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('the question', () => fakeWindow.warnings.length > 0);
    await settle();
    assert.match(fakeWindow.warnings[0].message, new RegExp(`"${path.basename(s.b.t.dir)}" has changes or a running action`));
    assert.deepEqual(fakeWindow.warnings[0].buttons, ['Close']);
    assert.equal(s.repos.length, 2, 'declined: open');
    assert.deepEqual(fakeWindow.executed.filter(c => c.command === 'git.close'), []);

    fakeWindow.warning = (_m, buttons) => buttons[0];
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('B gone', () => s.repos.length === 1);
    assert.equal(readFileSync(path.join(s.b.t.dir, 'f.txt'), 'utf8'), 'changed\n', 'the change is still in the file');
  });

  test('an untracked file counts as a change, too', async () => {
    const s = await use(setup());
    s.b.t.write('new.txt', 'x\n');
    await s.b.repo.status();
    fakeWindow.warning = () => undefined;
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('the question', () => fakeWindow.warnings.length > 0);
    assert.equal(s.repos.length, 2);
  });

  test('a question that waits in the repository shown counts as a running action', async () => {
    const s = await use(setup());
    const graph = new FakeSurface('graph');
    s.controller.attach(graph);
    s.send({ type: 'ready' }, graph);
    await settle();
    s.a.t.git('branch', 'feature');
    s.send({ type: 'deleteBranch', name: 'feature' }, graph);
    await until('the question', () => !!graph.last('ask'));
    fakeWindow.warning = () => undefined;
    s.send({ type: 'closeRepo', root: s.a.t.dir });
    await until('the question about closing', () => fakeWindow.warnings.length > 0);
    await new Promise(r => setTimeout(r, 100)); // the flow waits for its answer, so there is nothing to settle
    assert.equal(s.repos.length, 2, 'declined');
  });

  test('an action that is still running in it asks first, and once it is done the repository closes without a question', async () => {
    const s = await use(setup());
    let release!: () => void;
    let started = false;
    (s.b.repo as any).fetch = () => { started = true; return new Promise<void>(resolve => { release = resolve; }); };
    s.send({ type: 'selectRepo', root: s.b.t.dir });
    await until('B shown', () => shown(s) === s.b.t.dir);
    await settle();
    s.send({ type: 'fetch' });
    await until('the fetch', () => started);
    fakeWindow.warning = () => undefined;
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('the question', () => fakeWindow.warnings.length > 0);
    assert.equal(s.repos.length, 2, 'declined while the fetch runs');
    release();
    await settle();
    fakeWindow.warnings.length = 0;
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('B gone', () => s.repos.length === 1);
    assert.deepEqual(fakeWindow.warnings, [], 'no question once nothing runs');
  });

  test('a repository that is gone by the time of the answer is not closed twice', async () => {
    const s = await use(setup());
    s.b.t.write('f.txt', 'changed\n');
    await s.b.repo.status();
    fakeWindow.warning = () => { s.repos.splice(s.repos.indexOf(s.b.repo), 1); return 'Close'; }; // closed in Source Control meanwhile
    s.send({ type: 'closeRepo', root: s.b.t.dir });
    await until('the question', () => fakeWindow.warnings.length > 0);
    await settle();
    assert.deepEqual(fakeWindow.executed.filter(c => c.command === 'git.close'), []);
  });

  test('a root that is not open is ignored', async () => {
    const s = await use(setup());
    s.send({ type: 'closeRepo', root: path.join(path.dirname(s.a.t.dir), 'nowhere') });
    await settle();
    assert.deepEqual([fakeWindow.executed, fakeWindow.warnings, s.repos.length], [[], [], 2]);
  });
});

describe('who may add and close', () => {
  test('the list of the refs and the graph may; the details tab may not', async () => {
    const s = await use(setup());
    const details = new FakeSurface('details');
    s.controller.attach(details);
    s.send({ type: 'closeRepo', root: s.b.t.dir }, details);
    s.send({ type: 'addRepo' }, details);
    await settle();
    assert.deepEqual([s.repos.length, fakeWindow.openDialogs.length], [2, 0]);
    s.send({ type: 'closeRepo', root: s.b.t.dir }, s.refs);
    await until('B gone', () => s.repos.length === 1);
  });
});
