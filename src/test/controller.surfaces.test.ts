/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import type { ToWebview } from '../window/protocol';
import type { Surface } from '../window/routing';
import { refsData } from '../data/snapshot';
import { Emitter, fakeContext, fakeGit, fakeWindow, inScm } from './fakeVscode';

// The real controller.ts with two surfaces, as the graph panel and a list view of the refs will hang on it: what reaches
// which, by the type of the message and by the surface that sent the message being answered. `vscode` is the fake of
// fakeVscode.ts, the Git extension one FakeRepo over a real temporary repository.

const { BonsaiController } = require('../window/controller') as typeof import('../window/controller');
const { Dispatcher } = require('../window/dispatch') as typeof import('../window/dispatch');
const { BonsaiPanel } = require('../views/panel') as typeof import('../views/panel');
const { activate } = require('../extension') as typeof import('../extension');
const { BonsaiDetailsPanel } = require('../views/detailsPanel') as typeof import('../views/detailsPanel');
const { FlowHarness } = require('./flowHarness') as typeof import('./flowHarness');

/** A surface that notes what it gets; `visible` is what the user would see. */
class FakeSurface implements Surface {
  readonly got: ToWebview[] = [];
  readonly titles: string[] = [];
  constructor(readonly kind: Surface['kind'], public visible = true) {}
  post(msg: ToWebview) { this.got.push(msg); }
  setTitle(title: string) { this.titles.push(title); }
  types() { return this.got.map(m => m.type); }
  last<T extends ToWebview['type']>(type: T) { return this.got.filter(m => m.type === type).at(-1) as Extract<ToWebview, { type: T }> | undefined; }
}

// How many reads (load) and messages (Dispatcher.receive) are running: the repository may only go once Git is done with it.
// `loads` counts the reads that started.
let running = 0, loads = 0;
for (const [proto, name] of [[BonsaiController.prototype, 'load'], [Dispatcher.prototype, 'receive']] as const) {
  const orig = (proto as any)[name];
  (proto as any)[name] = async function (this: unknown, ...args: unknown[]) {
    running++;
    if (name === 'load') loads++;
    try { return await orig.apply(this, args); } finally { running--; }
  };
}

/** Closes the controller and waits for what still runs, then removes the repository. */
async function close(controller: InstanceType<typeof BonsaiController>, h: InstanceType<typeof FlowHarness>): Promise<void> {
  controller.dispose();
  const end = Date.now() + 15000;
  let quiet = 0;
  while (quiet < 3 && Date.now() < end) {
    await new Promise(r => setTimeout(r, 15));
    (controller as any).prompts.cancel(); // a flow that asks only now would wait for good
    quiet = running ? 0 : quiet + 1;
  }
  h.dispose();
}

/** Waits until `cond` holds. */
async function until(what: string, cond: () => boolean): Promise<void> {
  const end = Date.now() + 15000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

describe('the controller with a graph and a list view of the refs', () => {
  test('data reaches both, answers the one that asked, questions only the graph; ready of the list leaves them; detach ends it', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    h.t.git('branch', 'feature');
    h.t.git('branch', 'other');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const prompts = (controller as any).prompts;
    try {
      const graph = new FakeSurface('graph');
      const graph2 = new FakeSurface('graph');
      const refs = new FakeSurface('refs');
      controller.attach(graph);
      controller.attach(graph2);
      controller.attach(refs);
      assert.ok(graph.titles.at(-1)?.startsWith('Bonsai: '), 'the title of the graph, given on attach');
      assert.ok(refs.titles.at(-1)?.startsWith('Bonsai: '), 'the title of the list, given on attach');
      assert.equal(refs.got[0]?.type, 'repos', 'a surface hears of the repositories when it is attached');

      // Data packets go to both: the graph gets the whole one, the list its refs
      controller.receive({ type: 'ready' }, graph);
      await until('data in both', () => !!graph.last('data')?.commits.length && !!refs.last('refsData')?.refs.length);
      assert.deepEqual(refs.last('refsData'), { ...refsData(graph.last('data')!), root: graph.last('data')!.root }, 'the refs of the same packet');
      assert.ok(refs.types().includes('repos'), `repos in the list: ${refs.types()}`);
      assert.ok(!refs.types().some(t => t === 'data' || t === 'look' || t === 'activity'), `only the graph's in the list: ${refs.types()}`);
      const head = graph.last('data')!.commits[0].hash;

      // The answer to the second graph's request goes to that one only
      const graphBefore = graph.got.length;
      controller.receive({ type: 'details', hash: head }, graph2);
      await until('details in the second graph', () => !!graph2.last('details'));
      assert.equal(graph2.last('details')!.details.hash, head);
      assert.deepEqual(graph.got.slice(graphBefore).filter(m => m.type === 'details'), [], 'details in the graph');
      // … and the graph's own to the graph
      const otherBefore = graph2.got.length;
      controller.receive({ type: 'details', hash: head }, graph);
      await until('details in the graph', () => !!graph.last('details'));
      assert.deepEqual(graph2.got.slice(otherBefore).filter(m => m.type === 'details'), [], 'details of the graph in the second graph');
      assert.ok(!refs.types().includes('details'), 'details in the list');

      // A question of an action the list started shows in the graph only
      controller.receive({ type: 'deleteBranch', name: 'feature' }, refs);
      await until('the question in the graph', () => !!graph.last('ask'));
      assert.ok(!refs.types().includes('ask'), 'question in the list');
      const ask = graph.last('ask')!;

      // The list loads anew: the question stays open and can be answered
      controller.receive({ type: 'ready' }, refs);
      assert.equal(prompts.open, true, 'the question is open after ready of the list');
      controller.receive({ type: 'answer', id: ask.id, value: [0] }, graph);
      await until('feature deleted', () => !h.t.git('branch', '--list', 'feature').trim());

      // The graph loads anew: the question is cancelled, a late answer does nothing
      const asked = graph.got.filter(m => m.type === 'ask').length;
      controller.receive({ type: 'deleteBranch', name: 'other' }, refs);
      await until('the second question', () => graph.got.filter(m => m.type === 'ask').length > asked);
      const second = graph.last('ask')!;
      controller.receive({ type: 'ready' }, graph);
      assert.equal(prompts.open, false, 'the question is cancelled by ready of the graph');
      controller.receive({ type: 'answer', id: second.id, value: [0] }, graph);
      const datas = graph.got.filter(m => m.type === 'data').length;
      controller.receive({ type: 'refresh' }, graph);
      await until('a read after the answer', () => graph.got.filter(m => m.type === 'data').length > datas);
      assert.equal(h.t.git('branch', '--list', 'other').trim(), 'other', 'the branch of the cancelled question');

      // After detach the list gets nothing, nor do its messages run
      controller.detach(refs);
      const refsAtDetach = refs.got.length;
      const graphAtDetach = graph.got.filter(m => m.type === 'data').length;
      controller.receive({ type: 'refresh' }, graph);
      await until('data in the graph after detach', () => graph.got.filter(m => m.type === 'data').length > graphAtDetach);
      const handled: unknown[] = [];
      const onMessage = (controller as any).dispatcher.receive;
      (controller as any).dispatcher.receive = function (this: unknown, m: unknown) { handled.push(m); return onMessage.call(this, m); };
      controller.receive({ type: 'details', hash: head }, refs);
      controller.receive({ type: 'deleteBranch', name: 'other' }, refs);
      assert.deepEqual(handled, [], 'messages of the list handled after detach');
      assert.deepEqual(refs.got.slice(refsAtDetach).map(m => m.type), [], 'messages to the list after detach');
    } finally {
      await close(controller, h);
    }
  });

  test('the graphs hear whether a list of the refs can be seen (refsView): attached, hidden, shown, detached; a graph gets it with its ready', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const told = (s: FakeSurface) => s.got.filter(m => m.type === 'refsView').map(m => (m as { shown: boolean }).shown);
    try {
      const graph = new FakeSurface('graph');
      controller.attach(graph);
      controller.receive({ type: 'ready' }, graph);
      await until('data', () => !!graph.last('data'));
      await settle();
      assert.deepEqual(told(graph), [false], 'ready of the graph: no list');

      const refs = new FakeSurface('refs');
      controller.attach(refs);
      assert.deepEqual(graph.last('refsView'), { type: 'refsView', shown: true }, 'a visible list attached');
      assert.ok(!refs.types().includes('refsView'), 'the list told');
      refs.visible = false;
      controller.refsVisibility();
      assert.deepEqual(told(graph), [false, true, false], 'hidden');
      refs.visible = true;
      controller.refsVisibility();
      controller.refsVisibility();
      assert.deepEqual(told(graph), [false, true, false, true], 'shown, and told once');

      // A graph that comes later hears it with its ready
      const graph2 = new FakeSurface('graph');
      controller.attach(graph2);
      controller.receive({ type: 'ready' }, graph2);
      await settle();
      assert.deepEqual(graph2.last('refsView'), { type: 'refsView', shown: true }, 'the ready of a second graph');

      // A second list that cannot be seen changes nothing; the visible one detached, the graphs show their sidebar
      const hidden = new FakeSurface('refs', false);
      controller.attach(hidden);
      assert.deepEqual(told(graph), [false, true, false, true]);
      controller.detach(refs);
      assert.deepEqual(graph.last('refsView'), { type: 'refsView', shown: false }, 'the list detached');
      assert.deepEqual(graph2.last('refsView'), { type: 'refsView', shown: false });
      assert.ok(!hidden.types().includes('refsView') && !refs.types().includes('refsView'), 'a list told');
    } finally {
      await close(controller, h);
    }
  });

  test('the last graph detached cancels its open question: nobody could answer it', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    h.t.git('branch', 'feature');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    try {
      const graph = new FakeSurface('graph');
      const refs = new FakeSurface('refs');
      controller.attach(graph);
      controller.attach(refs);
      controller.receive({ type: 'deleteBranch', name: 'feature' }, graph);
      await until('the question', () => !!graph.last('ask'));
      controller.detach(refs);
      assert.equal((controller as any).prompts.open, true, 'still open after the list went');
      controller.detach(graph);
      assert.equal((controller as any).prompts.open, false, 'cancelled with the graph');
      await new Promise(r => setTimeout(r, 300));
      assert.equal(h.t.git('branch', '--list', 'feature').trim(), 'feature');
    } finally {
      await close(controller, h);
    }
  });
});

describe('a list of the refs', () => {
  test('gets refsData, not data; runs only what a list may send; an allowed checkout runs and its dialog shows in the graph', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    h.t.git('branch', 'feature');
    inScm(h.repo as any, true);
    await h.repo.status();
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const handled: string[] = [];
    const onMessage = (controller as any).dispatcher.receive;
    (controller as any).dispatcher.receive = function (this: unknown, m: { type: string }) { handled.push(m.type); return onMessage.call(this, m); };
    try {
      const graph = new FakeSurface('graph');
      const refs = new FakeSurface('refs');
      controller.attach(graph);
      controller.attach(refs);

      // Its ready alone brings the repositories and the refs; the graph gets the whole packet, never refsData
      controller.receive({ type: 'ready' }, refs);
      await until('refsData in the list', () => !!refs.last('refsData'));
      await settle();
      const data = graph.last('data')!;
      assert.deepEqual(refs.types(), ['repos', 'repos', 'refsData'], 'what the list got');
      assert.deepEqual(refs.last('refsData'), { ...refsData(data), root: h.t.dir });
      assert.deepEqual(refs.last('refsData')!.refs.filter(r => r.kind === 'head').map(r => r.name).sort(), ['feature', 'main']);
      assert.equal(refs.last('refsData')!.currentBranch, 'main');
      assert.ok(!graph.types().includes('refsData'), `refsData in the graph: ${graph.types()}`);

      // What only the graph view sends is not run when a list sends it
      h.t.write('f.txt', 'changed\n');
      await h.repo.status();
      handled.length = 0;
      for (const m of [
        { type: 'discard', paths: ['f.txt'] }, { type: 'commit', message: 'nope', amend: false }, { type: 'details', hash: data.commits[0].hash },
        { type: 'answer', id: 1, value: [2] }, { type: 'reset', hash: data.commits[0].hash },
      ]) controller.receive(m, refs);
      await settle();
      assert.deepEqual(handled, [], 'run from the list');
      assert.equal(readFileSync(path.join(h.t.dir, 'f.txt'), 'utf8'), 'changed\n', 'the change is still there');
      assert.ok(!refs.types().includes('details'), 'an answer in the list');

      // A checkout from the list: with local changes the dialog shows in the graph, not in the list (a graph whose page
      // is ready; one still loading gets it with its ready)
      controller.receive({ type: 'ready' }, graph);
      await settle();
      handled.length = 0;
      controller.receive({ type: 'checkout', ref: 'feature' }, refs);
      await until('the checkout dialog in the graph', () => graph.last('ask')?.question.kind === 'checkout');
      assert.deepEqual([...new Set(handled)], ['checkout'], 'run (a logged action passes onMessage twice)');
      const question = graph.last('ask')!.question;
      assert.equal(question.kind === 'checkout' && question.info.ref, 'feature');
      assert.ok(!refs.types().includes('ask'), 'the dialog in the list');
      // Its answer comes from the graph; the question of a list that is cancelled goes nowhere
      controller.receive({ type: 'answer', id: graph.last('ask')!.id }, graph);
      await settle();
      // Without them it switches at once
      h.t.git('checkout', '--', 'f.txt');
      await h.repo.status();
      controller.receive({ type: 'checkout', ref: 'feature' }, refs);
      await until('feature checked out', () => h.t.git('branch', '--show-current').trim() === 'feature');
      await until('the new current branch in the list', () => refs.last('refsData')?.currentBranch === 'feature');
    } finally {
      await close(controller, h);
    }
  });

  test('reveal goes to the open graph; with none it opens one and arrives after its ready, the last one only; after detach nothing', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const opened: FakeSurface[] = [];
    controller.openGraph = () => { const g = new FakeSurface('graph'); opened.push(g); controller.attach(g); };
    const target = (name: string) => ({ kind: 'ref', refKind: 'head', name, hash: 'h' + name }) as const;
    try {
      const graph = new FakeSurface('graph');
      const refs = new FakeSurface('refs');
      controller.attach(graph);
      controller.attach(refs);
      controller.receive({ type: 'ready' }, graph);
      await until('data', () => !!graph.last('data'));

      // An open graph gets it at once, as the list sent it; the list gets nothing back
      controller.receive({ type: 'reveal', target: { ...target('main'), extra: 1 } as any }, refs);
      assert.deepEqual(graph.last('reveal'), { type: 'reveal', target: target('main'), root: h.t.dir });
      assert.equal(opened.length, 0, 'opened another graph');
      assert.ok(!refs.types().includes('reveal'), 'reveal in the list');
      controller.receive({ type: 'reveal', target: { kind: 'view', view: 'changes' } }, refs);
      assert.deepEqual(graph.last('reveal')?.target, { kind: 'view', view: 'changes' });

      // The graph is closed: the extension opens one, which gets the last request once it is ready
      controller.detach(graph);
      controller.receive({ type: 'reveal', target: target('first') }, refs);
      assert.equal(opened.length, 1, 'the graph opened');
      const fresh = opened[0];
      controller.receive({ type: 'reveal', target: target('second') }, refs);
      assert.equal(opened.length, 1, 'opened again while the new one is coming up');
      assert.ok(!fresh.types().includes('reveal'), 'reveal before the page is ready');
      controller.receive({ type: 'ready' }, fresh);
      assert.deepEqual(fresh.got.filter(m => m.type === 'reveal'), [{ type: 'reveal', target: target('second'), root: h.t.dir }], 'the last request, once');
      await until('data in the new graph', () => !!fresh.last('data'));
      controller.receive({ type: 'ready' }, fresh);
      assert.equal(fresh.got.filter(m => m.type === 'reveal').length, 1, 'delivered again on the next ready');

      // A request the graph cannot read is dropped
      controller.receive({ type: 'reveal', target: { kind: 'view', view: 'details' } as any }, refs);
      assert.equal(fresh.got.filter(m => m.type === 'reveal').length, 1, 'a target that is none');

      // A detached list asks nothing any more
      controller.detach(refs);
      controller.detach(fresh);
      controller.receive({ type: 'reveal', target: target('late') }, refs);
      assert.equal(opened.length, 1, 'a detached list opened the graph');
    } finally {
      await close(controller, h);
    }
  });

  test('a question of its action waits for a graph that is attached but not ready; a ready one gets it at once; the first ready of another graph leaves it open', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    for (const b of ['one', 'two', 'three']) h.t.git('branch', b);
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const prompts = (controller as any).prompts;
    const asks = (s: FakeSurface) => s.got.filter(m => m.type === 'ask') as Extract<ToWebview, { type: 'ask' }>[];
    const branch = (b: string) => h.t.git('branch', '--list', b).trim();
    try {
      // Attached, its page not loaded yet: the question waits for its ready, which leaves it open
      const graph = new FakeSurface('graph');
      const refs = new FakeSurface('refs');
      controller.attach(graph);
      controller.attach(refs);
      controller.receive({ type: 'deleteBranch', name: 'one' }, refs);
      await until('the question', () => prompts.open);
      assert.deepEqual(asks(graph), [], 'the question before the page is ready');
      controller.receive({ type: 'ready' }, graph);
      assert.equal(asks(graph).length, 1, 'the question once the page is ready');
      assert.equal(prompts.open, true, 'open after the ready');
      controller.receive({ type: 'answer', id: asks(graph)[0].id, value: [0] }, graph);
      await until('one deleted', () => !branch('one'));
      await settle();

      // Ready: at once
      controller.receive({ type: 'deleteBranch', name: 'two' }, refs);
      await until('the question in the ready graph', () => asks(graph).length === 2);
      controller.receive({ type: 'answer', id: asks(graph)[1].id, value: [0] }, graph);
      await until('two deleted', () => !branch('two'));
      await settle();

      // Two graphs, neither ready: the first ready gets it, the first ready of the other does not cancel it
      controller.detach(graph);
      const g1 = new FakeSurface('graph');
      const g2 = new FakeSurface('graph');
      controller.attach(g1);
      controller.attach(g2);
      controller.receive({ type: 'deleteBranch', name: 'three' }, refs);
      await until('the third question', () => prompts.open);
      assert.deepEqual([asks(g1), asks(g2)], [[], []], 'before a ready');
      controller.receive({ type: 'ready' }, g1);
      assert.equal(asks(g1).length, 1, 'in the graph that said ready');
      controller.receive({ type: 'ready' }, g2);
      assert.equal(prompts.open, true, 'open after the first ready of the other graph');
      controller.receive({ type: 'answer', id: asks(g1)[0].id, value: [0] }, g1);
      await until('three deleted', () => !branch('three'));
    } finally {
      await close(controller, h);
    }
  });

  test('a reveal kept for a graph that went before it was ready is dropped', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const opened: FakeSurface[] = [];
    controller.openGraph = () => { const g = new FakeSurface('graph'); opened.push(g); controller.attach(g); };
    try {
      const refs = new FakeSurface('refs');
      controller.attach(refs);
      controller.receive({ type: 'reveal', target: { kind: 'view', view: 'changes' } }, refs);
      assert.equal(opened.length, 1, 'the graph opened');
      controller.detach(opened[0]);
      const later = new FakeSurface('graph');
      controller.attach(later);
      controller.receive({ type: 'ready' }, later);
      await until('data in the later graph', () => !!later.last('data'));
      await settle();
      assert.deepEqual(later.types().filter(t => t === 'reveal'), [], 'the old reveal in a graph opened later');
    } finally {
      await close(controller, h);
    }
  });
});

describe('ready and the look', () => {
  test('a ready gets the look to the surface that said it, a graph or a details tab; a list of the refs gets none, nor do the others', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const looks = (s: FakeSurface) => s.got.filter(m => m.type === 'look').length;
    try {
      const graph = new FakeSurface('graph');
      const graph2 = new FakeSurface('graph');
      const details = new FakeSurface('details');
      const refs = new FakeSurface('refs');
      for (const s of [graph, graph2, details, refs]) controller.attach(s);
      controller.receive({ type: 'ready' }, graph);
      await until('data', () => !!graph.last('data'));
      await settle();
      assert.deepEqual([looks(graph), looks(graph2), looks(details), looks(refs)], [1, 0, 0, 0], 'the ready of the graph');
      controller.receive({ type: 'ready' }, refs);
      await settle();
      assert.deepEqual([looks(graph), looks(graph2), looks(details), looks(refs)], [1, 0, 0, 0], 'the ready of the list');
      controller.receive({ type: 'ready' }, details);
      await settle();
      assert.deepEqual([looks(graph), looks(graph2), looks(details), looks(refs)], [1, 0, 1, 0], 'the ready of the details tab');
    } finally {
      await close(controller, h);
    }
  });
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Longer than the timer that reads after a change (300 ms). */
const AFTER_TIMER = 450;

/** Waits until no read and no message is running. */
async function settle(): Promise<void> {
  const end = Date.now() + 15000;
  let quiet = 0;
  while (quiet < 3) {
    await sleep(15);
    quiet = running ? 0 : quiet + 1;
    if (Date.now() > end) throw new Error('the controller did not settle');
  }
}

/** The state event of a FakeRepo, as the Git extension fires it after a status run; before the controller listens. */
function stateEvents(repo: unknown): Emitter {
  const e = new Emitter();
  (repo as any).state.onDidChange = e.event;
  return e;
}

/** Two repositories, A selected in Source Control; their ui events (a click in Source Control) and state events. */
function twoRepos() {
  const a = new FlowHarness(), b = new FlowHarness();
  a.t.commitFile('f.txt', 'a\n', 'A: base');
  b.t.commitFile('f.txt', 'b\n', 'B: base');
  const ui = [inScm(a.repo as any, true), inScm(b.repo as any, false)];
  const state = [stateEvents(a.repo), stateEvents(b.repo)];
  /** The user clicks `h` in Source Control. */
  const scm = (h: typeof a) => {
    for (const x of [a, b]) (x.repo as any).ui.selected = x === h;
    ui[h === a ? 0 : 1].fire();
  };
  return { a, b, state, scm };
}

const subjects = (m: ToWebview | undefined) => m?.type === 'data' ? m.commits.map(c => c.subject) : [];

describe('the controller without a visible view', () => {
  test('a detached graph leaves it as it was: attached again, its ready gets the chosen repository in full', async () => {
    const { a, b } = twoRepos();
    const controller = new BonsaiController(fakeContext(), fakeGit([a.repo as any, b.repo as any]));
    const c = controller as any;
    try {
      const first = new FakeSurface('graph');
      controller.attach(first);
      controller.receive({ type: 'ready' }, first);
      await until('A', () => subjects(first.last('data'))[0] === 'A: base');
      controller.receive({ type: 'selectRepo', root: b.t.dir }, first);
      await until('B', () => subjects(first.last('data'))[0] === 'B: base');
      controller.receive({ type: 'loadMore' }, first);
      await settle();
      const cache = c.logCache;
      assert.equal(c.logLimit, 2000, 'precondition: a second page');

      controller.detach(first);
      const atDetach = first.got.length;
      const second = new FakeSurface('graph');
      controller.attach(second);
      assert.equal(second.last('repos')?.selected, b.t.dir, 'the chosen repository on attach');
      assert.ok(second.titles.at(-1)?.endsWith(path.basename(b.t.dir)), `title: ${second.titles}`);
      controller.receive({ type: 'ready' }, second);
      await until('data in the second graph', () => !!second.last('data'));
      await settle();
      assert.deepEqual(subjects(second.last('data')), ['B: base'], 'the packet of the chosen repository');
      assert.ok(second.types().includes('look'), `look: ${second.types()}`);
      assert.equal(c.logCache, cache, 'the log was read again');
      assert.equal(c.logLimit, 2000, 'the pages of the log');
      assert.deepEqual(first.got.slice(atDetach).map(m => m.type), [], 'messages to the detached graph');
    } finally {
      await close(controller, a);
      b.dispose();
    }
  });

  test('a change of the state is read only while a surface is visible; ready and refresh of a hidden one are read', async () => {
    const { a, b, state } = twoRepos();
    const atStart = loads;
    const controller = new BonsaiController(fakeContext(), fakeGit([a.repo as any, b.repo as any]));
    try {
      const graph = new FakeSurface('graph', false);
      const refs = new FakeSurface('refs', false);
      controller.attach(graph);
      controller.attach(refs);
      await settle();
      assert.equal(loads, atStart, 'reads before a view said ready');

      // Asked for: read although nothing is visible
      controller.receive({ type: 'ready' }, graph);
      await until('data after ready of a hidden graph', () => !!graph.last('data'));
      await settle();
      let n = loads;
      // The refresh button asks Git for the status first: repo.state only follows it with a delay, so no read may start before
      const readsWhenStatusEnded: number[] = [];
      for (const r of [a, b]) {
        const status = r.repo.status.bind(r.repo);
        (r.repo as any).status = async () => { await status(); readsWhenStatusEnded.push(loads); };
      }
      controller.receive({ type: 'refresh' }, refs);
      await until('a read after refresh of a hidden list', () => loads > n);
      await settle();
      assert.deepEqual(readsWhenStatusEnded, [n], 'refresh read before Git had answered the status, or did not ask');

      // Not asked for
      n = loads;
      state[0].fire();
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'reads after a change while no view is visible');

      refs.visible = true;
      state[0].fire();
      await until('a read after a change while the list is visible', () => loads > n);
      await settle();
    } finally {
      await close(controller, a);
      b.dispose();
    }
  });

  test('what changed while hidden is read and sent when the view shows again (wake)', async () => {
    const { a, b, state, scm } = twoRepos();
    const controller = new BonsaiController(fakeContext(), fakeGit([a.repo as any, b.repo as any]));
    try {
      const graph = new FakeSurface('graph', false);
      controller.attach(graph);
      controller.receive({ type: 'ready' }, graph);
      await until('A', () => subjects(graph.last('data'))[0] === 'A: base');
      await settle();

      // A new commit in A while the graph is hidden
      a.t.commitFile('g.txt', 'g\n', 'A: second');
      await a.repo.status();
      let n = loads;
      state[0].fire();
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'read while hidden');
      graph.visible = true;
      controller.wake();
      await until('A: second after wake', () => subjects(graph.last('data'))[0] === 'A: second');
      await settle();

      // Source Control switches to B while the graph is hidden: the name at once, the packet when it shows
      graph.visible = false;
      n = loads;
      scm(b);
      assert.equal(graph.last('repos')?.selected, b.t.dir, 'repos of B');
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'read of B while hidden');
      graph.visible = true;
      controller.wake();
      await until('B after wake', () => subjects(graph.last('data'))[0] === 'B: base');
    } finally {
      await close(controller, a);
      b.dispose();
    }
  });

  test('dispose: no listener or timer reads afterwards, and a surface that still sends is ignored', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    const ui = inScm(h.repo as any, true);
    const state = stateEvents(h.repo);
    const opened = new Emitter<unknown>();
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any], opened));
    try {
      const graph = new FakeSurface('graph');
      controller.attach(graph);
      controller.receive({ type: 'ready' }, graph);
      await until('data', () => !!graph.last('data'));
      await settle();

      h.t.commitFile('g.txt', 'g\n', 'second');
      await h.repo.status();
      state.fire(); // the timer runs
      controller.dispose();
      const n = loads, got = graph.got.length;
      await sleep(AFTER_TIMER);
      state.fire();
      ui.fire();
      opened.fire(undefined);
      controller.receive({ type: 'refresh' }, graph);
      controller.receive({ type: 'ready' }, graph);
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'reads after dispose');
      assert.deepEqual(graph.got.slice(got).map(m => m.type), [], 'messages after dispose');
    } finally {
      await close(controller, h);
    }
  });
});

/** The webview panel as the panel uses it; `toHost` is the page, `close` the user closing the tab. */
function fakePanel(): any {
  const p: any = {
    visible: true, title: '', iconPath: undefined, got: [] as ToWebview[],
    webview: {
      html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: unknown) => u,
      onDidReceiveMessage: (l: (m: unknown) => void) => { p.toHost = l; return { dispose() {} }; },
      postMessage: async (m: ToWebview) => { p.got.push(m); return true; },
    },
    onDidDispose: (l: () => void) => { p.close = l; return { dispose() {} }; },
    onDidChangeViewState: (l: (e: unknown) => void) => { p.viewState = l; return { dispose() {} }; },
    reveal() {}, dispose() {},
  };
  return p;
}

/** The webview view as refsView.ts uses it; `toHost` is the page, `visibility` VS Code telling it shows or hides, `close` its end. */
function fakeView(): any {
  const v: any = {
    visible: true, got: [] as ToWebview[],
    webview: {
      options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: unknown) => u,
      onDidReceiveMessage: (l: (m: unknown) => void) => { v.toHost = l; return { dispose() {} }; },
      postMessage: async (m: ToWebview) => { v.got.push(m); return true; },
    },
    onDidChangeVisibility: (l: () => void) => { v.visibility = l; return { dispose() {} }; },
    onDidDispose: (l: () => void) => { v.close = l; return { dispose() {} }; },
  };
  return v;
}

describe('Bonsai opened through the extension', () => {
  test('closing the tab keeps the controller; reopened it keeps the chosen repository; a hidden tab reads when it shows; deactivating ends it', async () => {
    const { a, b, state } = twoRepos();
    const opened = new Emitter<unknown>();
    const git = fakeGit([a.repo as any, b.repo as any], opened);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    /** One per controller: how many listen to repositories opening. */
    const controllers = () => (opened as any).ls.length;
    let panel: any;
    fakeWindow.panel = () => (panel = fakePanel());
    const data = (p: any) => subjects(p.got.filter((m: ToWebview) => m.type === 'data').at(-1));
    let deactivated = false;
    const deactivate = () => { deactivated = true; for (const d of ctx.subscriptions) d.dispose(); };
    try {
      await activate(ctx);
      assert.equal(controllers(), 0, 'a controller before Bonsai was opened');
      fakeWindow.commands.get('bonsai.open')!();
      const first = panel;
      assert.equal(controllers(), 1, 'the controller on the first use');
      first.toHost({ type: 'ready' });
      await until('A', () => data(first)[0] === 'A: base');
      first.toHost({ type: 'selectRepo', root: b.t.dir });
      await until('B', () => data(first)[0] === 'B: base');
      await settle();

      // The tab is hidden: a change waits until it shows
      first.visible = false;
      b.t.commitFile('g.txt', 'g\n', 'B: second');
      await b.repo.status();
      let n = loads;
      state[1].fire();
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'read while the tab is hidden');
      first.visible = true;
      first.viewState({ webviewPanel: first });
      await until('B: second once the tab shows', () => data(first)[0] === 'B: second');
      await settle();

      // Closed: the controller stays, and reads nothing on its own
      first.close();
      assert.equal(BonsaiPanel.current, undefined, 'the panel after closing');
      assert.equal(controllers(), 1, 'the controller after closing the tab');
      n = loads;
      state[1].fire();
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'read with the tab closed');

      // Reopened: the same controller, and the repository chosen in the dropdown stays
      fakeWindow.commands.get('bonsai.open')!();
      const second = panel;
      assert.notEqual(second, first, 'a new tab');
      assert.equal(controllers(), 1, 'controllers after reopening');
      assert.equal(second.got.find((m: ToWebview) => m.type === 'repos')?.selected, b.t.dir, 'the repository of the reopened tab');
      assert.ok(second.title.endsWith(path.basename(b.t.dir)), `title: ${second.title}`);
      second.toHost({ type: 'ready' });
      await until('B in the reopened tab', () => data(second)[0] === 'B: second');
      assert.ok(second.got.some((m: ToWebview) => m.type === 'look'), 'look in the reopened tab');
      await settle();
      const repos = second.got.filter((m: ToWebview) => m.type === 'repos').length;
      opened.fire(undefined);
      assert.ok(second.got.filter((m: ToWebview) => m.type === 'repos').length > repos, 'a repository opening reaches the reopened tab');
      await settle();

      deactivate();
      assert.equal(controllers(), 0, 'controllers after deactivating');
    } finally {
      if (!deactivated) deactivate();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      a.dispose();
      b.dispose();
    }
  });

  test('the view of the refs: resolved, it makes the controller and hangs on it; hidden it reads nothing; disposed it is detached; resolved again it is back', async () => {
    const { a, b, state } = twoRepos();
    await a.repo.status(); // the fake learns the name of the branch now that there is a commit
    const opened = new Emitter<unknown>();
    const git = fakeGit([a.repo as any, b.repo as any], opened);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    const controllers = () => (opened as any).ls.length;
    let panel: any;
    fakeWindow.panel = () => (panel = fakePanel());
    try {
      await activate(ctx);
      const registered = fakeWindow.views.get('bonsai.refs');
      assert.ok(registered, 'the provider of the view');
      assert.equal(registered.options?.webviewOptions?.retainContextWhenHidden, true, 'the page stays when the view is hidden');
      assert.equal(controllers(), 0, 'a controller before the view showed');

      const view = fakeView();
      registered.provider.resolveWebviewView(view, {}, {});
      assert.equal(controllers(), 1, 'the controller, made by the view');
      assert.equal(view.webview.options.enableScripts, true);
      assert.match(view.webview.html, /refsview\.js/, 'the page of the view');
      assert.doesNotMatch(view.webview.html, /main\.js|gravatar/, 'nothing of the graph view');
      assert.deepEqual(view.got.map((m: ToWebview) => m.type), ['repos'], 'attached: the repositories');
      assert.equal(view.description, path.basename(a.t.dir), 'the repository in the header of the view');

      // Its ready brings the refs, not the whole packet
      view.toHost({ type: 'ready' });
      await until('refsData in the view', () => view.got.some((m: ToWebview) => m.type === 'refsData'));
      await settle();
      assert.ok(!view.got.some((m: ToWebview) => m.type === 'data' || m.type === 'look'), `only what a list gets: ${view.got.map((m: ToWebview) => m.type)}`);
      const refsOf = () => view.got.filter((m: ToWebview) => m.type === 'refsData').at(-1);
      assert.equal(refsOf().currentBranch, 'main');
      assert.equal(refsOf().root, a.t.dir);

      // Hidden: a change is not read; shown again: it is (wake)
      view.visible = false;
      view.visibility();
      a.t.git('branch', 'hidden-change');
      let n = loads;
      state[0].fire();
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'read while the view is hidden');
      view.visible = true;
      view.visibility();
      await until('the new branch once the view shows', () => refsOf().refs.some((r: { name: string }) => r.name === 'hidden-change'));
      await settle();

      // Opening the graph uses the same controller
      fakeWindow.commands.get('bonsai.open')!();
      assert.equal(controllers(), 1, 'controllers after opening the graph');
      assert.ok(BonsaiPanel.current, 'the graph');

      // Disposed: detached, its messages are not run and it gets nothing
      view.close();
      const got = view.got.length;
      n = loads;
      view.toHost({ type: 'refresh' });
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'a refresh of the disposed view was read');
      panel.toHost({ type: 'refresh' });
      await until('a read for the graph', () => loads > n);
      await settle();
      assert.equal(view.got.length, got, 'messages to the disposed view');

      // Resolved again (VS Code does that when the view is moved or shown anew): attached again, same controller
      const again = fakeView();
      registered.provider.resolveWebviewView(again, {}, {});
      assert.equal(controllers(), 1, 'controllers after resolving again');
      again.toHost({ type: 'ready' });
      await until('refsData in the view resolved again', () => again.got.some((m: ToWebview) => m.type === 'refsData'));
      await settle();
    } finally {
      for (const d of ctx.subscriptions) d.dispose();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      a.dispose();
      b.dispose();
    }
  });

  test('the view of the refs shown or hidden by VS Code, or disposed: the graph tab hears it and shows its sidebar only while the view cannot be seen', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const git = fakeGit([h.repo as any]);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    let panel: any;
    fakeWindow.panel = () => (panel = fakePanel());
    const told = () => panel.got.filter((m: ToWebview) => m.type === 'refsView').map((m: { shown: boolean }) => m.shown);
    try {
      await activate(ctx);
      fakeWindow.commands.get('bonsai.open')!();
      panel.toHost({ type: 'ready' });
      await until('data in the graph', () => panel.got.some((m: ToWebview) => m.type === 'data'));
      await settle();
      assert.deepEqual(told(), [false]);

      const view = fakeView();
      fakeWindow.views.get('bonsai.refs')!.provider.resolveWebviewView(view, {}, {});
      assert.deepEqual(told(), [false, true], 'resolved and visible');
      view.visible = false;
      view.visibility();
      assert.deepEqual(told(), [false, true, false], 'hidden (another container of the Activity Bar)');
      view.visible = true;
      view.visibility();
      assert.deepEqual(told(), [false, true, false, true], 'shown again');
      view.close();
      assert.deepEqual(told(), [false, true, false, true, false], 'disposed');
      await settle();
    } finally {
      for (const d of ctx.subscriptions) d.dispose();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      h.dispose();
    }
  });

  test('from the view: reveal brings a hidden graph tab to the front without taking the focus; a question with no graph open opens it and arrives after its ready', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    h.t.git('branch', 'feature');
    inScm(h.repo as any, true);
    const git = fakeGit([h.repo as any]);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    const panels: any[] = [];
    fakeWindow.panel = () => { const p = fakePanel(); p.reveals = [] as unknown[][]; p.reveal = (...args: unknown[]) => { p.reveals.push(args); }; panels.push(p); return p; };
    const target = { kind: 'ref', refKind: 'head', name: 'main', hash: h.t.git('rev-parse', 'HEAD').trim() } as const;
    const asks = (p: any) => p.got.filter((m: ToWebview) => m.type === 'ask');
    try {
      await activate(ctx);
      const view = fakeView();
      fakeWindow.views.get('bonsai.refs')!.provider.resolveWebviewView(view, {}, {});
      view.toHost({ type: 'ready' });
      fakeWindow.commands.get('bonsai.open')!();
      const graph = panels[0];
      assert.equal(graph.shownWith?.preserveFocus, false, 'the command opens the graph with the focus, as before');
      graph.toHost({ type: 'ready' });
      await until('data in the graph', () => graph.got.some((m: ToWebview) => m.type === 'data'));
      await settle();

      // A visible graph: the reveal goes there, nothing is brought to the front
      view.toHost({ type: 'reveal', target });
      assert.equal(graph.got.filter((m: ToWebview) => m.type === 'reveal').length, 1);
      assert.deepEqual(graph.reveals, [], 'a visible graph brought to the front');

      // Hidden behind another tab: brought to the front, the focus stays in the view
      graph.visible = false;
      view.toHost({ type: 'reveal', target });
      assert.equal(graph.got.filter((m: ToWebview) => m.type === 'reveal').length, 2, 'the reveal in the hidden graph');
      assert.equal(graph.reveals.length, 1, 'the hidden graph brought to the front');
      assert.equal(graph.reveals[0][1], true, 'preserveFocus');
      assert.equal(panels.length, 1, 'another tab');

      // A question of an action of the view while the graph is hidden: it shows there, and the tab comes forward
      view.toHost({ type: 'deleteBranch', name: 'feature' });
      await until('the question in the hidden graph', () => asks(graph).length === 1);
      assert.equal(graph.reveals.length, 2, 'brought to the front for the question');
      assert.notEqual(graph.reveals[1][1], true, 'the question takes the focus');
      graph.toHost({ type: 'answer', id: asks(graph)[0].id });
      await settle();

      // No graph: the action of the view opens one, its question waits for the page and survives its ready
      graph.close();
      view.toHost({ type: 'deleteBranch', name: 'feature' });
      await until('a new tab', () => panels.length === 2);
      const fresh = panels[1];
      assert.notEqual(fresh.shownWith?.preserveFocus, true, 'opened for a question: with the focus');
      await sleep(50);
      assert.deepEqual(asks(fresh), [], 'the question before the page is ready');
      fresh.toHost({ type: 'ready' });
      assert.equal(asks(fresh).length, 1, 'the question once the page is ready');
      assert.equal(asks(fresh)[0].root, h.t.dir, 'stamped');
      fresh.toHost({ type: 'answer', id: asks(fresh)[0].id, value: [0] });
      await until('feature deleted', () => !h.t.git('branch', '--list', 'feature').trim());
      fresh.toHost({ type: 'ready' });
      assert.equal(asks(fresh).length, 1, 'delivered again on the next ready');
      await settle();
    } finally {
      for (const d of ctx.subscriptions) d.dispose();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      h.dispose();
    }
  });

  test('a reveal of a list of the refs with the tab closed opens the tab, whose page gets it once it is ready', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const git = fakeGit([h.repo as any]);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    let panel: any;
    fakeWindow.panel = () => (panel = fakePanel());
    const target = { kind: 'ref', refKind: 'head', name: 'main', hash: h.t.git('rev-parse', 'HEAD').trim() } as const;
    try {
      await activate(ctx);
      fakeWindow.commands.get('bonsai.open')!();
      const first = panel;
      const controller = (BonsaiPanel.current as any).controller as InstanceType<typeof BonsaiController>;
      first.close();
      const refs = new FakeSurface('refs');
      controller.attach(refs);
      controller.receive({ type: 'reveal', target }, refs);
      assert.notEqual(panel, first, 'a new tab');
      assert.ok(BonsaiPanel.current, 'the panel');
      const second = panel;
      assert.ok(!second.got.some((m: ToWebview) => m.type === 'reveal'), 'reveal before the page is ready');
      second.toHost({ type: 'ready' });
      assert.deepEqual(second.got.filter((m: ToWebview) => m.type === 'reveal'), [{ type: 'reveal', target, root: h.t.dir }]);
      await until('data in the new tab', () => second.got.some((m: ToWebview) => m.type === 'data'));
      await settle();
    } finally {
      for (const d of ctx.subscriptions) d.dispose();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      h.dispose();
    }
  });
});

describe('the details tab', () => {
  test('follows the selection of the graph while it can be seen, asks itself, and its answers reach it alone; the graph hears whether it shows', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    h.t.commitFile('f.txt', 'second\n', 'second');
    inScm(h.repo as any, true);
    const state = stateEvents(h.repo);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const handled: string[] = [];
    const onMessage = (controller as any).dispatcher.receive;
    (controller as any).dispatcher.receive = function (this: unknown, m: { type: string }) { handled.push(m.type); return onMessage.call(this, m); };
    try {
      const graph = new FakeSurface('graph');
      const refs = new FakeSurface('refs');
      controller.attach(graph);
      controller.attach(refs);
      controller.receive({ type: 'ready' }, graph);
      await until('data', () => !!graph.last('data'));
      await settle();
      assert.deepEqual(graph.last('detailsTab'), { type: 'detailsTab', shown: false }, 'ready of the graph: no tab');
      const [second, base] = graph.last('data')!.commits.map(c => c.hash);
      controller.receive({ type: 'selection', selection: { hash: second, extra: 1 } as any }, graph);

      // Attached and visible: the graph hears of it; its ready brings the repositories, the look and the selection, no read
      const details = new FakeSurface('details');
      controller.attach(details);
      assert.deepEqual(graph.last('detailsTab'), { type: 'detailsTab', shown: true });
      const reads = loads;
      details.got.length = 0;
      controller.receive({ type: 'ready' }, details);
      await settle();
      assert.deepEqual(details.types(), ['repos', 'look', 'selection'], 'what the tab got on ready');
      assert.deepEqual(details.last('selection'), { type: 'selection', selection: { hash: second }, root: h.t.dir }, 'the selection, as the graph sent it, stamped');
      assert.equal(loads, reads, 'its ready read the repository');
      assert.ok(!refs.types().includes('selection') && !graph.types().includes('selection'), 'the selection elsewhere');

      // A new selection reaches the tab; its requests are answered to it, not to the graph
      controller.receive({ type: 'selection', selection: { hash: base } }, graph);
      assert.deepEqual(details.last('selection')?.selection, { hash: base });
      const graphGot = graph.got.length;
      controller.receive({ type: 'details', hash: base }, details);
      controller.receive({ type: 'fileDiff', hash: base, path: 'f.txt', status: 'A' } as any, details);
      await until('the answers in the tab', () => !!details.last('details') && !!details.last('fileDiff'));
      await settle();
      assert.equal(details.last('details')!.details.hash, base);
      assert.deepEqual(graph.got.slice(graphGot).map(m => m.type).filter(t => t === 'details' || t === 'fileDiff'), [], 'answers in the graph');
      assert.ok(!refs.types().includes('details'));
      // One that fails: the error goes to the tab
      controller.receive({ type: 'details', hash: 'f'.repeat(40) }, details);
      await until('the error in the tab', () => !!details.last('error'));
      assert.ok(!graph.got.slice(graphGot).some(m => m.type === 'error'), 'the error in the graph');

      // What a details tab may not send is not run
      handled.length = 0;
      for (const m of [
        { type: 'selection', selection: { hash: second } }, { type: 'openDetails' }, { type: 'closeDetails' }, { type: 'refresh' },
        { type: 'checkout', ref: 'main' }, { type: 'loadDiff', path: 'f.txt', staged: false }, { type: 'answer', id: 1 },
      ]) controller.receive(m, details);
      await settle();
      assert.deepEqual(handled, [], 'run from the tab');
      assert.deepEqual(details.last('selection')?.selection, { hash: base }, 'the tab selected something');

      // Hidden: the graph shows its pane again, the tab gets no selection and reads nothing; shown, it gets the last one
      details.visible = false;
      controller.detailsVisibility();
      assert.deepEqual(graph.last('detailsTab'), { type: 'detailsTab', shown: false });
      const atHide = details.got.length;
      controller.receive({ type: 'selection', selection: { hash: second } }, graph);
      assert.deepEqual(details.got.slice(atHide), [], 'a hidden tab got the selection');
      details.visible = true;
      controller.detailsVisibility();
      assert.deepEqual(details.last('selection')?.selection, { hash: second }, 'the selection it missed');
      assert.deepEqual(graph.last('detailsTab'), { type: 'detailsTab', shown: true });

      // A visible tab alone does not make the controller read on its own: it shows no data packet
      graph.visible = false;
      refs.visible = false;
      let n = loads;
      state.fire();
      await sleep(AFTER_TIMER);
      assert.equal(loads, n, 'read for the tab alone');
      graph.visible = true;
      refs.visible = true;

      // The look: what the graph saves reaches the tab at once; what the tab saves is kept, the graph is not told
      controller.receive({ type: 'saveLook', look: { ws: true, eol: false, wrap: false, iws: false, ctx: 5 } }, graph);
      await until('the look in the tab', () => details.last('look')?.look?.ctx === 5);
      const graphLooks = graph.got.filter(m => m.type === 'look').length;
      controller.receive({ type: 'saveLook', look: { ws: false, eol: false, wrap: true, iws: false, ctx: 3 } }, details);
      await settle();
      assert.equal(graph.got.filter(m => m.type === 'look').length, graphLooks, 'the look of the tab in the graph');
      controller.receive({ type: 'ready' }, graph);
      await settle();
      assert.equal(graph.last('look')?.look?.wrap, true, 'the graph gets it with its ready');

      // Detached: the graph shows its pane again; the tab gets nothing more
      controller.detach(details);
      assert.deepEqual(graph.last('detailsTab'), { type: 'detailsTab', shown: false });
      n = details.got.length;
      controller.receive({ type: 'selection', selection: { hash: base } }, graph);
      controller.receive({ type: 'details', hash: base }, details);
      await settle();
      assert.equal(details.got.length, n, 'messages to the detached tab');
    } finally {
      await close(controller, h);
    }
  });

  test('the last graph closed empties the tab; a graph opened later changes nothing there until it selects', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const controller = new BonsaiController(fakeContext(), fakeGit([h.repo as any]));
    const selections = (s: FakeSurface) => s.got.filter(m => m.type === 'selection').map(m => (m as { selection: unknown }).selection);
    try {
      const graph = new FakeSurface('graph');
      const details = new FakeSurface('details');
      controller.attach(graph);
      controller.attach(details);
      controller.receive({ type: 'ready' }, graph);
      await until('data', () => !!graph.last('data'));
      await settle();
      const head = graph.last('data')!.commits[0].hash;
      controller.receive({ type: 'selection', selection: { hash: head } }, graph);
      assert.deepEqual(selections(details).at(-1), { hash: head });

      controller.detach(graph);
      assert.deepEqual(selections(details).at(-1), null, 'the tab after the last graph went');
      const told = selections(details).length;
      const later = new FakeSurface('graph');
      controller.attach(later);
      controller.receive({ type: 'ready' }, later);
      await until('data in the later graph', () => !!later.last('data'));
      await settle();
      assert.equal(selections(details).length, told, 'the tab heard of a graph that selected nothing');
      details.got.length = 0;
      controller.receive({ type: 'ready' }, details);
      assert.deepEqual(selections(details), [null], 'the ready of the tab: the old selection');
      controller.receive({ type: 'selection', selection: { hash: head } }, later);
      assert.deepEqual(selections(details).at(-1), { hash: head }, 'what the later graph selects');
    } finally {
      await close(controller, h);
    }
  });

  test('a selection of another repository is none: stamped with the old one it is dropped, kept from before a switch it is not shown', async () => {
    const { a, b, scm } = twoRepos();
    const controller = new BonsaiController(fakeContext(), fakeGit([a.repo as any, b.repo as any]));
    try {
      const graph = new FakeSurface('graph');
      const details = new FakeSurface('details');
      controller.attach(graph);
      controller.attach(details);
      controller.receive({ type: 'ready' }, graph);
      await until('A', () => subjects(graph.last('data'))[0] === 'A: base');
      const hashA = graph.last('data')!.commits[0].hash;
      controller.receive({ type: 'selection', selection: { hash: hashA }, root: a.t.dir }, graph);
      assert.deepEqual(details.last('selection'), { type: 'selection', selection: { hash: hashA }, root: a.t.dir });

      scm(b);
      assert.equal(details.last('repos')?.selected, b.t.dir, 'the tab hears of the switch');
      // Sent before the graph heard of it
      controller.receive({ type: 'selection', selection: { hash: 'late' }, root: a.t.dir }, graph);
      assert.notDeepEqual(details.last('selection')?.selection, { hash: 'late' }, 'a selection of A after the switch');
      details.got.length = 0;
      controller.receive({ type: 'ready' }, details);
      assert.deepEqual(details.last('selection'), { type: 'selection', selection: null, root: b.t.dir }, 'the one of A, shown in B');
    } finally {
      await close(controller, a);
      b.dispose();
    }
  });

  test('through the extension: the button of the graph opens it beside the graph, once; hidden and shown it tells the graph; Show here closes it', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const git = fakeGit([h.repo as any]);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    const panels: any[] = [];
    fakeWindow.panel = () => {
      const p = fakePanel();
      p.reveals = [] as unknown[][];
      p.reveal = (...args: unknown[]) => { p.reveals.push(args); };
      p.dispose = () => p.close(); // VS Code fires onDidDispose
      panels.push(p);
      return p;
    };
    const shown = (p: any) => p.got.filter((m: ToWebview) => m.type === 'detailsTab').at(-1)?.shown;
    try {
      await activate(ctx);
      fakeWindow.commands.get('bonsai.open')!();
      const graph = panels[0];
      graph.toHost({ type: 'ready' });
      await until('data in the graph', () => graph.got.some((m: ToWebview) => m.type === 'data'));
      await settle();
      const head = graph.got.find((m: ToWebview) => m.type === 'data').commits[0].hash;
      graph.toHost({ type: 'selection', selection: { hash: head } });

      graph.toHost({ type: 'openDetails' });
      assert.equal(panels.length, 2, 'the tab opened');
      const tab = panels[1];
      assert.equal(BonsaiDetailsPanel.current !== undefined, true);
      assert.equal(tab.viewType, 'bonsai.details');
      assert.equal(tab.title, 'Bonsai: Details');
      assert.deepEqual(tab.shownWith, { viewColumn: -2, preserveFocus: true }, 'beside the graph, the focus stays');
      assert.match(tab.webview.html, /detailsview\.js/);
      assert.match(tab.webview.html, /img-src data:;/, 'pictures of a diff');
      assert.doesNotMatch(tab.webview.html, /main\.js|gravatar/, 'nothing of the graph view');
      assert.equal(shown(graph), true, 'the graph hears of it');
      tab.toHost({ type: 'ready' });
      assert.deepEqual(tab.got.filter((m: ToWebview) => m.type === 'selection').at(-1), { type: 'selection', selection: { hash: head }, root: h.t.dir });

      // Once: the button again brings it to the front
      graph.toHost({ type: 'openDetails' });
      assert.equal(panels.length, 2, 'a second tab');
      assert.equal(tab.reveals.length, 1);

      // Behind another tab: the graph shows its pane; in front again: it gets the selection it missed
      tab.visible = false;
      tab.viewState({ webviewPanel: tab });
      assert.equal(shown(graph), false);
      graph.toHost({ type: 'selection', selection: null });
      const got = tab.got.length;
      tab.visible = true;
      tab.viewState({ webviewPanel: tab });
      assert.equal(shown(graph), true);
      assert.deepEqual(tab.got.slice(got).filter((m: ToWebview) => m.type === 'selection').map((m: any) => m.selection), [null]);

      // Show here
      graph.toHost({ type: 'closeDetails' });
      assert.equal(BonsaiDetailsPanel.current, undefined, 'the tab closed');
      assert.equal(shown(graph), false, 'the graph shows its pane again');
      const after = tab.got.length;
      tab.toHost({ type: 'details', hash: head });
      await settle();
      assert.equal(tab.got.length, after, 'a closed tab is answered');
    } finally {
      for (const d of ctx.subscriptions) d.dispose();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      h.dispose();
    }
  });
});

describe('tabs restored after a reload of the window', () => {
  test('the serializers take the graph tab and the details tab back as if opened; a second tab of a kind is dropped; closed, they are detached', async () => {
    const h = new FlowHarness();
    h.t.commitFile('f.txt', 'base\n', 'base');
    inScm(h.repo as any, true);
    const git = fakeGit([h.repo as any]);
    fakeWindow.gitExtension = { isActive: true, exports: { enabled: true, getAPI: () => git } };
    const ctx = { ...fakeContext(), subscriptions: [] as { dispose(): unknown }[] };
    const created: any[] = [];
    fakeWindow.panel = () => { const p = fakePanel(); created.push(p); return p; };
    /** A tab VS Code brings back: its webview has the options it was opened with, its page is gone. */
    const restored = () => {
      const p = fakePanel();
      p.webview.options = {};
      p.reveals = [] as unknown[][];
      p.reveal = (...args: unknown[]) => { p.reveals.push(args); };
      p.disposed = 0;
      p.dispose = () => { p.disposed++; p.close?.(); };
      return p;
    };
    const proto = BonsaiController.prototype as any;
    const opened = proto.opened;
    let openedCalls = 0;
    proto.opened = function (this: unknown) { openedCalls++; return opened.call(this); };
    const shown = (p: any) => p.got.filter((m: ToWebview) => m.type === 'detailsTab').at(-1)?.shown;
    const media = path.join(__dirname, '..', '..', 'media');
    try {
      await activate(ctx);
      const graphs = fakeWindow.serializers.get('bonsai');
      const tabs = fakeWindow.serializers.get('bonsai.details');
      assert.ok(graphs, 'a serializer of the graph tab');
      assert.ok(tabs, 'a serializer of the details tab');
      // VS Code activates the extension for a tab it restores, before startup has finished
      const events: string[] = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).activationEvents;
      assert.ok(events.includes(`onWebviewPanel:${BonsaiPanel.viewType}`) && events.includes(`onWebviewPanel:${BonsaiDetailsPanel.viewType}`), `activationEvents: ${events}`);

      // The graph tab: its page anew, attached to the controller made now, and opened as by the command
      const graph = restored();
      await graphs.deserializeWebviewPanel(graph, { view: 'changes' });
      assert.ok(BonsaiPanel.current, 'the restored tab is the panel');
      assert.equal(openedCalls, 1, 'opened() as for a tab opened by the command');
      assert.equal(graph.webview.options.enableScripts, true);
      assert.deepEqual(graph.webview.options.localResourceRoots.map((u: { fsPath: string }) => u.fsPath), [media]);
      assert.match(graph.webview.html, /main\.js/, 'the page of the graph view');
      assert.ok(graph.title.startsWith('Bonsai: '), `title: ${graph.title}`);
      assert.deepEqual(graph.got.map((m: ToWebview) => m.type), ['repos'], 'attached: the repositories');
      graph.toHost({ type: 'ready' });
      await until('data in the restored graph', () => graph.got.some((m: ToWebview) => m.type === 'data'));
      await settle();
      const head = graph.got.find((m: ToWebview) => m.type === 'data').commits[0].hash;
      assert.equal(shown(graph), false, 'no details tab yet');

      // The command brings the restored tab to the front: there is one graph tab
      fakeWindow.commands.get('bonsai.open')!();
      assert.equal(created.length, 0, 'a new graph tab');
      assert.equal(graph.reveals.length, 1, 'the restored tab brought to the front');

      // The details tab: its page anew, attached; the graph hears of it; empty until the graph has selected something
      const tab = restored();
      await tabs.deserializeWebviewPanel(tab, { selection: { hash: head }, root: h.t.dir });
      assert.ok(BonsaiDetailsPanel.current, 'the restored tab is the details tab');
      assert.equal(tab.webview.options.enableScripts, true);
      assert.deepEqual(tab.webview.options.localResourceRoots.map((u: { fsPath: string }) => u.fsPath), [media]);
      assert.match(tab.webview.html, /detailsview\.js/, 'the page of the details tab');
      assert.equal(shown(graph), true, 'the graph hears of the restored tab');
      tab.toHost({ type: 'ready' });
      assert.deepEqual(tab.got.filter((m: ToWebview) => m.type === 'selection').at(-1)?.selection, null, 'nothing selected yet');
      graph.toHost({ type: 'selection', selection: { hash: head } });
      assert.deepEqual(tab.got.filter((m: ToWebview) => m.type === 'selection').at(-1), { type: 'selection', selection: { hash: head }, root: h.t.dir });
      graph.toHost({ type: 'openDetails' });
      assert.equal(created.length, 0, 'a new details tab');
      assert.equal(tab.reveals.length, 1, 'the restored details tab brought to the front');

      // A second tab of a kind (two were restored): dropped, the first stays
      const extraGraph = restored();
      await graphs.deserializeWebviewPanel(extraGraph, {});
      assert.equal(extraGraph.disposed, 1, 'the second graph tab closed');
      assert.equal((BonsaiPanel.current as any)?.panel, graph, 'the first graph tab stays the panel');
      assert.equal(extraGraph.toHost, undefined, 'the second graph tab listened');
      assert.equal(extraGraph.webview.html, '', 'a page in the second graph tab');
      const extraTab = restored();
      await tabs.deserializeWebviewPanel(extraTab, {});
      assert.equal(extraTab.disposed, 1, 'the second details tab closed');
      assert.equal((BonsaiDetailsPanel.current as any)?.panel, tab, 'the first details tab stays');
      assert.equal(extraTab.toHost, undefined, 'the second details tab listened');
      assert.equal(shown(graph), true, 'the graph still sees the first details tab');
      assert.equal(openedCalls, 1, 'opened() for a dropped tab');

      // Closed: detached like a tab opened by the command
      tab.close();
      assert.equal(BonsaiDetailsPanel.current, undefined);
      assert.equal(shown(graph), false, 'the graph shows its pane again');
      const tabGot = tab.got.length;
      tab.toHost({ type: 'details', hash: head });
      graph.close();
      assert.equal(BonsaiPanel.current, undefined);
      const n = loads, graphGot = graph.got.length;
      graph.toHost({ type: 'refresh' });
      await sleep(50);
      await settle();
      assert.equal(loads, n, 'a refresh of the closed graph tab was read');
      assert.equal(graph.got.length, graphGot, 'messages to the closed graph tab');
      assert.equal(tab.got.length, tabGot, 'messages to the closed details tab');
    } finally {
      proto.opened = opened;
      for (const d of ctx.subscriptions) d.dispose();
      await settle().catch(() => undefined);
      fakeWindow.panel = fakeWindow.gitExtension = undefined;
      h.dispose();
    }
  });
});
