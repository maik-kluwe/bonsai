/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import * as path from 'path';
import type { ToHost, ToWebview } from '../window/protocol';
import type { Surface } from '../window/routing';
import { fakeContext, fakeGit, fakeWindow, inScm } from './fakeVscode';

// What the controller asks of VS Code itself when a view says "open this": the editors (diffs, files, the merge editor),
// the browser, the clipboard and the window of the interactive rebase. The real controller.ts against the fake of vscode
// (fakeVscode.ts); the Git extension is one FakeRepo over a real temporary repository, and its `toGitUri` writes down
// which version of which file a `git:` address stands for. What the editors then show is VS Code's own and cannot be
// tested here, only that the right one is asked for, with the right versions.

const { BonsaiController } = require('../window/controller') as typeof import('../window/controller');
const { Dispatcher } = require('../window/dispatch') as typeof import('../window/dispatch');
const { FlowHarness } = require('./flowHarness') as typeof import('./flowHarness');

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

class FakeSurface implements Surface {
  readonly got: ToWebview[] = [];
  constructor(readonly kind: Surface['kind'], public visible = true) {}
  post(msg: ToWebview) { this.got.push(msg); }
  setTitle() {}
  last<T extends ToWebview['type']>(type: T) { return this.got.filter(m => m.type === type).at(-1) as Extract<ToWebview, { type: T }> | undefined; }
}

// How many reads and messages are running: the repository may only go once Git is done with it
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

/** The webview panel as rebasePanel.ts uses it; `toHost` is the page, `closed` whether the window was disposed. */
function fakePanel(): any {
  const p: any = {
    iconPath: undefined, got: [] as unknown[], closed: false,
    webview: {
      html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: unknown) => u,
      onDidReceiveMessage: (l: (m: unknown) => void) => { p.toHost = l; return { dispose() {} }; },
      postMessage: async (m: unknown) => { p.got.push(m); return true; },
    },
    onDidDispose: (l: () => void) => { p.onClose = l; return { dispose() {} }; },
    dispose() { p.closed = true; p.onClose?.(); },
  };
  return p;
}

/** A `git:` address as the fake of the Git extension makes it: the file and the version of it (a ref, '' for the index). */
const git = (dir: string, rel: string, ref: string) => ({ git: true, fsPath: path.join(dir, rel), ref });
/** A file in the working tree. */
const file = (dir: string, rel: string) => ({ fsPath: path.join(dir, rel) });
/** What a test compares: an address of the working tree by its path alone, a `git:` address with its version. */
const plain = (x: any): any => Array.isArray(x) ? x.map(plain) : x && typeof x === 'object' && 'fsPath' in x && !x.git ? { fsPath: x.fsPath } : x;
const gitAddress = (u: any, ref: string) => ({ git: true, fsPath: u.fsPath, ref });

let live: { controller: InstanceType<typeof BonsaiController>; h: InstanceType<typeof FlowHarness> } | undefined;

/** A repository with `a.txt` (1, 2, 3) and `c.txt` in one commit; a graph view is attached and has its data. */
async function open() {
  const h = new FlowHarness();
  h.t.commitFile('a.txt', '1\n2\n3\n', 'base');
  h.t.commitFile('c.txt', 'c\n', 'cfile');
  inScm(h.repo as any, true);
  const api = Object.assign(fakeGit([h.repo as any]), { toGitUri: gitAddress });
  const controller = new BonsaiController(fakeContext(), api);
  const graph = new FakeSurface('graph');
  controller.attach(graph);
  live = { controller, h };
  controller.receive({ type: 'ready' }, graph);
  await until('data', () => !!graph.last('data'));
  await settle();
  /** Sends a message and waits until it has been handled. */
  const send = async (m: ToHost) => { controller.receive(m, graph); await settle(); };
  return { h, controller, graph, send, dir: h.t.dir, executed: () => fakeWindow.executed.map(e => ({ command: e.command, args: plain(e.args) as unknown[] })) };
}

afterEach(async () => {
  fakeWindow.error = undefined; fakeWindow.panel = undefined;
  fakeWindow.executed.length = 0; fakeWindow.clipboard.length = 0; fakeWindow.external.length = 0; fakeWindow.informed.length = 0;
  if (!live) return;
  const { controller, h } = live;
  live = undefined;
  controller.dispose();
  const end = Date.now() + 15000;
  let quiet = 0;
  while (quiet < 3 && Date.now() < end) {
    await new Promise(r => setTimeout(r, 15));
    (controller as any).prompts.cancel();
    quiet = running ? 0 : quiet + 1;
  }
  h.dispose();
});

describe('a file of a commit', () => {
  test('opens as a diff between the versions the commit stands for, titled with the short hash', async () => {
    const s = await open();
    const hash = s.h.t.git('rev-parse', 'HEAD').trim(), parent = s.h.t.git('rev-parse', 'HEAD~1').trim();
    await s.send({ type: 'openDiff', hash, parent, status: 'M', path: 'c.txt' });
    assert.deepEqual(s.executed(), [{
      command: 'vscode.diff',
      args: [git(s.dir, 'c.txt', parent), git(s.dir, 'c.txt', hash), `c.txt (${hash.slice(0, 7)})`, { preview: true }],
    }]);
  });

  test('has nothing on the left when it was added, and nothing on the right when it was deleted', async () => {
    const s = await open();
    const hash = s.h.t.git('rev-parse', 'HEAD').trim(), parent = s.h.t.git('rev-parse', 'HEAD~1').trim();
    await s.send({ type: 'openDiff', hash, parent, status: 'A', path: 'c.txt' });
    await s.send({ type: 'openDiff', hash, parent, status: 'D', path: 'c.txt' });
    const [added, deleted] = s.executed().map(e => e.args as any[]);
    assert.deepEqual([added[0].ref, added[1].ref], [EMPTY_TREE, hash], 'added: nothing before it');
    assert.deepEqual([deleted[0].ref, deleted[1].ref], [parent, EMPTY_TREE], 'deleted: nothing after it');
  });

  test('a renamed file is looked up under its old name on the left; a root commit compares with nothing', async () => {
    const s = await open();
    const hash = s.h.t.git('rev-parse', 'HEAD').trim();
    await s.send({ type: 'openDiff', hash, parent: 'p', status: 'R', path: 'new.txt', oldPath: 'old.txt' });
    await s.send({ type: 'openDiff', hash, status: 'M', path: 'c.txt' });
    const [renamed, root] = s.executed().map(e => e.args as any[]);
    assert.deepEqual([renamed[0].fsPath, renamed[1].fsPath], [path.join(s.dir, 'old.txt'), path.join(s.dir, 'new.txt')]);
    assert.equal(root[0].ref, EMPTY_TREE, 'no parent: the empty tree');
  });

  test('compared between two refs, the diff is between those refs, not the commit and its parent', async () => {
    const s = await open();
    await s.send({ type: 'openDiff', hash: 'h'.repeat(40), base: 'refs/one', target: 'refs/two', status: 'M', path: 'a.txt' });
    const [args] = s.executed().map(e => e.args as any[]);
    assert.deepEqual([args[0].ref, args[1].ref], ['refs/one', 'refs/two']);
  });
});

describe('a local change', () => {
  const kinds = async () => {
    const s = await open();
    s.h.t.write('a.txt', '1\n2\n3\nmore\n');                 // modified, not staged
    s.h.t.write('staged.txt', 's\n'); s.h.t.git('add', 'staged.txt');   // added to the index
    s.h.t.write('new.txt', 'n\n');                              // untracked
    await s.send({ type: 'refresh' });
    fakeWindow.executed.length = 0;
    return s;
  };
  const run = async (s: Awaited<ReturnType<typeof kinds>>, rel: string, staged: boolean) => {
    await s.send({ type: 'openChange', path: rel, staged });
    return s.executed().map(e => e.args as any[]);
  };

  test('unstaged: the version in the index against the working copy', async () => {
    const s = await kinds();
    const [[left, right, title, options]] = await run(s, 'a.txt', false);
    assert.deepEqual(left, git(s.dir, 'a.txt', '~'), 'the staged version (VS Code calls it "~")');
    assert.deepEqual(right, file(s.dir, 'a.txt'), 'the file as it is');
    assert.equal(title, 'a.txt (Working Tree)');
    assert.deepEqual(options, { preview: true });
  });

  test('staged: HEAD against the index', async () => {
    const s = await kinds();
    s.h.t.git('add', 'a.txt');
    await s.send({ type: 'refresh' });
    fakeWindow.executed.length = 0;
    const [[left, right, title]] = await run(s, 'a.txt', true);
    assert.deepEqual(left, git(s.dir, 'a.txt', 'HEAD'));
    assert.deepEqual(right, git(s.dir, 'a.txt', ''), 'the index is the version with the empty ref');
    assert.match(title, /^a\.txt /);
  });

  test('a new file has nothing on the left', async () => {
    const s = await kinds();
    const [[untrackedLeft, untrackedRight]] = await run(s, 'new.txt', false);
    assert.deepEqual([untrackedLeft.ref, untrackedRight], [EMPTY_TREE, file(s.dir, 'new.txt')], 'untracked');
    fakeWindow.executed.length = 0;
    const [[addedLeft, addedRight]] = await run(s, 'staged.txt', true);
    assert.deepEqual([addedLeft.ref, addedRight.ref], [EMPTY_TREE, ''], 'staged as new');
  });

  test('a file that is gone has nothing on the right', async () => {
    const s = await kinds();
    s.h.t.git('rm', '-q', '--', 'c.txt'); s.h.t.git('reset', '-q', '--', 'c.txt');
    await s.send({ type: 'refresh' });
    fakeWindow.executed.length = 0;
    const [[left, right]] = await run(s, 'c.txt', false);
    assert.deepEqual([left.ref, right.ref], ['~', EMPTY_TREE]);
  });

  test('in conflict it is opened as a file, where VS Code offers its merge editor', async () => {
    const s = await open();
    s.h.t.git('checkout', '-q', '-b', 'other'); s.h.t.write('a.txt', 'other\n'); s.h.t.commit('other');
    s.h.t.git('checkout', '-q', 'main'); s.h.t.write('a.txt', 'main\n'); s.h.t.commit('main');
    assert.equal(s.h.t.tryGit('merge', 'other').code, 1);
    await s.send({ type: 'refresh' });
    fakeWindow.executed.length = 0;
    await s.send({ type: 'openChange', path: 'a.txt', staged: false });
    assert.deepEqual(s.executed(), [{ command: 'vscode.open', args: [file(s.dir, 'a.txt')] }]);
    fakeWindow.executed.length = 0;
    await s.send({ type: 'mergeEditor', path: 'a.txt' });
    assert.deepEqual(s.executed(), [{ command: 'git.openMergeEditor', args: [file(s.dir, 'a.txt')] }]);
  });

  test('a file that is no change (any more) opens nothing', async () => {
    const s = await kinds();
    assert.deepEqual(await run(s, 'c.txt', false), []);
    assert.deepEqual(await run(s, 'nope.txt', true), []);
  });
});

describe('a file in the editor', () => {
  test('opens at a line, counted from 1', async () => {
    const s = await open();
    await s.send({ type: 'openFile', path: 'a.txt', line: 3 });
    const [[address, options]] = s.executed().map(e => e.args as any[]);
    assert.deepEqual(address, file(s.dir, 'a.txt'));
    assert.deepEqual([options.selection.startLine, options.selection.startCharacter], [2, 0], 'zero-based for VS Code');
  });

  test('opens without a line when the line is no line number', async () => {
    const s = await open();
    for (const line of [undefined, 0, -4, 2.5, NaN, '3' as unknown as number]) await s.send({ type: 'openFile', path: 'a.txt', line });
    const calls = s.executed();
    assert.equal(calls.length, 6);
    assert.ok(calls.every(c => c.command === 'vscode.open' && c.args.length === 1), 'only the file, no selection');
  });

  test('a line of the staged diff is looked up in the working copy, where unstaged changes moved it', async () => {
    const s = await open();
    s.h.t.write('a.txt', '1\n2\n3\n4\n'); s.h.t.git('add', 'a.txt');
    s.h.t.write('a.txt', 'x\ny\n1\n2\n3\n4\n');           // two lines on top, not staged
    await s.h.repo.status();
    await s.send({ type: 'openFile', path: 'a.txt', line: 3, staged: true });
    await s.send({ type: 'openFile', path: 'a.txt', line: 3 });
    const [staged, plain] = s.executed().map(e => (e.args as any[])[1].selection.startLine);
    assert.equal(staged, 4, 'line 3 of the index is line 5 of the file');
    assert.equal(plain, 2, 'a line of the working copy stays');
  });
});

describe('links and the clipboard', () => {
  test('only web addresses go to the browser', async () => {
    const s = await open();
    for (const url of ['https://github.com/x/y/pull/new/topic', 'HTTP://example.org/a', 'javascript:alert(1)', 'file:///C:/Windows/notepad.exe', 'vscode://settings/x', 'command:workbench.action.reloadWindow', 'ftp://example.org']) {
      await s.send({ type: 'openUrl', url });
    }
    assert.deepEqual(fakeWindow.external, ['https://github.com/x/y/pull/new/topic', 'HTTP://example.org/a']);
  });

  test('the text a view wants copied lands on the clipboard', async () => {
    const s = await open();
    await s.send({ type: 'copy', text: 'feature/login' });
    assert.deepEqual(fakeWindow.clipboard, ['feature/login']);
  });

  test('the commit info is what Git shows of the commit: hash, author, message', async () => {
    const s = await open();
    const hash = s.h.t.git('rev-parse', 'HEAD').trim();
    await s.send({ type: 'copyCommitInfo', hash });
    assert.equal(fakeWindow.clipboard.length, 1);
    assert.match(fakeWindow.clipboard[0], new RegExp(`^commit ${hash}\\n`));
    assert.match(fakeWindow.clipboard[0], /\n\s+cfile$/);
  });
});

describe('Compare with local changes', () => {
  /** The commit "cfile" (a.txt and c.txt), then one that changes a.txt, adds b.txt and deletes c.txt; one more file is untracked. */
  async function changed() {
    const s = await open();
    const base = s.h.t.git('rev-parse', 'HEAD').trim();
    s.h.t.write('a.txt', 'changed\n'); s.h.t.write('b.txt', 'b\n'); s.h.t.git('rm', '-q', 'c.txt'); s.h.t.commit('third');
    s.h.t.write('u.txt', 'u\n');
    return { s, base };
  }

  test('opens one multi-file diff of what differs from the commit, untracked files included', async () => {
    const { s, base } = await changed();
    await s.send({ type: 'compareLocal', hash: base });
    const [call] = s.executed();
    assert.equal(call.command, 'vscode.changes');
    const [title, resources] = call.args as [string, any[][]];
    assert.match(title, new RegExp(base.slice(0, 7)));
    const byFile = Object.fromEntries(resources.map(([uri, left, right]) => [path.basename(uri.fsPath), [left, right]]));
    assert.deepEqual(Object.keys(byFile).sort(), ['a.txt', 'b.txt', 'c.txt', 'u.txt']);
    assert.deepEqual(byFile['a.txt'], [git(s.dir, 'a.txt', base), file(s.dir, 'a.txt')], 'changed: the commit against the file');
    assert.deepEqual([byFile['b.txt'][0].ref, byFile['b.txt'][1]], [EMPTY_TREE, file(s.dir, 'b.txt')], 'new since: nothing on the left');
    assert.deepEqual([byFile['u.txt'][0].ref, byFile['u.txt'][1]], [EMPTY_TREE, file(s.dir, 'u.txt')], 'untracked is new');
    assert.deepEqual([byFile['c.txt'][0].ref, byFile['c.txt'][1].ref], [base, EMPTY_TREE], 'gone since: nothing on the right');
  });

  test('says so when nothing differs', async () => {
    const s = await open();
    await s.send({ type: 'compareLocal', hash: s.h.t.git('rev-parse', 'HEAD').trim() });
    assert.deepEqual(s.executed(), [], 'no empty diff');
    assert.deepEqual(fakeWindow.informed, [`No differences from ${s.h.t.git('rev-parse', '--short=7', 'HEAD').trim()}.`]);
  });
});

describe('the window of the interactive rebase', () => {
  /** "first", "second", "third" on top of a base; the tab of the window is the fake panel. */
  async function withCommits() {
    const s = await open();
    for (const n of ['first', 'second', 'third']) s.h.t.commitFile(`${n}.txt`, n, n);
    await s.send({ type: 'refresh' });
    const panels: any[] = [];
    fakeWindow.panel = () => { const p = fakePanel(); panels.push(p); return p; };
    const errors: string[] = [];
    fakeWindow.error = m => errors.push(m);
    const log = () => s.h.t.git('log', '--format=%s').trim().split('\n');
    return { s, panels, errors, log, hash: (rev: string) => s.h.t.git('rev-parse', rev).trim() };
  }

  test('opens a tab of its own for the commits from the one chosen, and tells the page about them when it is ready', async () => {
    const { s, panels, errors, hash } = await withCommits();
    await s.send({ type: 'interactiveRebase', hash: hash('HEAD~1') });
    assert.equal(panels.length, 1);
    const panel = panels[0];
    assert.match(panel.title, /Interactive rebase of 'main'/);
    assert.match(panel.webview.html, /rebasedlg\.js/);
    assert.match(String(panel.iconPath?.fsPath), /icon\.svg$/);
    assert.deepEqual(panel.got, [], 'nothing before the page says ready');
    panel.toHost({ type: 'ready' });
    await until('init', () => panel.got.length > 0);
    const init = panel.got[0];
    assert.equal(init.type, 'init');
    assert.equal(init.branch, 'main');
    assert.deepEqual(init.commits.map((c: any) => c.subject), ['second', 'third']);
    assert.equal(init.dirty, false);
    assert.deepEqual(errors, []);
  });

  test('Cancel closes the tab and changes nothing', async () => {
    const { s, panels, log, hash } = await withCommits();
    const before = log(), tip = hash('HEAD');
    await s.send({ type: 'interactiveRebase', hash: hash('HEAD~1') });
    panels[0].toHost({ type: 'cancel' });
    await until('closed', () => panels[0].closed);
    assert.equal(hash('HEAD'), tip);
    assert.deepEqual(log(), before);
  });

  test('Start rewrites the branch as planned, and the activity log has an entry of it', async () => {
    const { s, panels, errors, log, hash } = await withCommits();
    const second = hash('HEAD~1'), third = hash('HEAD');
    await s.send({ type: 'interactiveRebase', hash: second });
    panels[0].toHost({ type: 'start', autostash: false, entries: [{ hash: second, action: 'drop' }, { hash: third, action: 'pick' }] });
    await until('rewritten', () => log().length === 4);
    await settle();
    assert.deepEqual(log(), ['third', 'first', 'cfile', 'base'], '"second" is gone');
    assert.deepEqual(errors, []);
    assert.equal(panels[0].closed, true, 'the tab is gone');
    await until('the entry', () => !!s.graph.last('activity')?.entries.some(e => e.title === 'Interactive rebase'));
    const entry = s.graph.last('activity')!.entries.find(e => e.title === 'Interactive rebase')!;
    assert.equal(entry.subtitle, second.slice(0, 7));
    assert.equal(entry.ok, true);
  });

  test('a branch that moved while the window was open is not rewritten: the user is told, the tab closes', async () => {
    const { s, panels, errors, hash } = await withCommits();
    await s.send({ type: 'interactiveRebase', hash: hash('HEAD~1') });
    s.h.t.commitFile('later.txt', 'later', 'later');   // a commit since the window opened
    const tip = hash('HEAD');
    panels[0].toHost({ type: 'start', autostash: false, entries: [{ hash: hash('HEAD~2'), action: 'pick' }, { hash: hash('HEAD~1'), action: 'pick' }] });
    await until('error', () => errors.length > 0);
    assert.match(errors[0], /The branch changed since the rebase window was opened/);
    assert.equal(hash('HEAD'), tip, 'nothing was rewritten');
    assert.equal(panels[0].closed, true);
  });

  test('"onto" opens it for the commits the branch has beyond a ref', async () => {
    const { s, panels, hash } = await withCommits();
    s.h.t.git('branch', 'base-here', hash('HEAD~2'));
    await s.send({ type: 'interactiveRebaseOnto', ref: 'base-here' });
    panels[0].toHost({ type: 'ready' });
    await until('init', () => panels[0].got.length > 0);
    assert.deepEqual(panels[0].got[0].commits.map((c: any) => c.subject), ['second', 'third']);
  });

  test('refuses with a reason and opens no tab: a commit of another branch, a merge in the range, nothing to rebase', async () => {
    const { s, panels, errors, hash } = await withCommits();
    s.h.t.git('checkout', '-q', '-b', 'side', hash('HEAD~2')); s.h.t.commitFile('side.txt', 's', 'side work');
    const side = hash('HEAD');
    s.h.t.git('checkout', '-q', 'main');
    await s.send({ type: 'interactiveRebase', hash: side });
    assert.match(errors.at(-1)!, /not part of the current branch/);

    await s.send({ type: 'interactiveRebaseOnto', ref: 'HEAD' });
    assert.match(errors.at(-1)!, /Nothing to rebase/);

    s.h.t.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    await s.send({ type: 'interactiveRebase', hash: hash('HEAD~2') });
    assert.match(errors.at(-1)!, /include a merge commit/);
    assert.equal(errors.length, 3);
    assert.deepEqual(panels, [], 'no window for any of them');
  });
});
