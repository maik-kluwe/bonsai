/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import * as path from 'path';
import { readFileSync } from 'fs';
import type { ToWebview } from '../protocol';
import type { FlowHarness as FlowHarnessT } from './flowHarness';
import type { WebviewPage as WebviewPageT } from './dom';

// A switch of the repository while work for the old one is still on its way, and a stash made during a checkout.
//
// Unlike scenario.ts these run the real panel.ts: `vscode` is replaced by a small fake before panel.ts is loaded,
// the Git extension's API by two FakeRepos (real temporary repositories), the webview by the real page in jsdom.
// A switch "via Source Control" is what vscode.git does (extensions/git/dist/main.js, class of `ui`):
// `ui.selected` changes and `ui.onDidChange` fires; panel.ts follows it while no repository was picked in the dropdown.

class Emitter<T = void> {
  private ls: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => { this.ls.push(l); return { dispose: () => { this.ls = this.ls.filter(x => x !== l); } }; };
  fire(e: T) { for (const l of [...this.ls]) l(e); }
}

const uri = (p: string) => ({ fsPath: p, path: p, scheme: 'file', toString: () => p });
let building: PanelHarness | undefined;
const fakeVscode = {
  Uri: { joinPath: (b: { fsPath: string }, ...p: string[]) => uri(path.join(b.fsPath, ...p)), file: uri, parse: (s: string) => ({ toString: () => s }) },
  ViewColumn: { One: 1, Active: -1 },
  ProgressLocation: { Notification: 15 },
  window: {
    activeTextEditor: undefined,
    createWebviewPanel: () => building!.makePanel(),
    showErrorMessage: async (m: string) => { building?.errors.push(m); return undefined; },
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    withProgress: (_o: unknown, fn: () => Promise<unknown>) => fn(),
    createOutputChannel: () => ({ clear() {}, show() {}, append() {}, dispose() {} }),
  },
  workspace: { getConfiguration: () => ({ get: (_k: string, d: unknown) => d }), workspaceFolders: undefined },
  commands: { executeCommand: async () => undefined },
  env: { language: 'en', clipboard: { writeText: async () => {} }, openExternal: async () => true },
};
const Module = require('module') as { _load: (req: string, ...rest: unknown[]) => unknown };
const load = Module._load;
Module._load = function (req: string, ...rest: unknown[]) { return req === 'vscode' ? fakeVscode : load.call(this, req, ...rest); };

const { BonsaiPanel } = require('../panel') as typeof import('../panel');
const { FlowHarness } = require('./flowHarness') as typeof import('./flowHarness');
const { WebviewPage } = require('./dom') as typeof import('./dom');
const { handleRepoMessage } = require('../messages') as typeof import('../messages');

// What is running in the panel: reads (load) and messages of the view (onMessage)
let loads = 0, messages = 0;
const proto = BonsaiPanel.prototype as any;
for (const [name, inc] of [['load', (n: number) => { loads += n; }], ['onMessage', (n: number) => { messages += n; }]] as const) {
  const orig = proto[name];
  proto[name] = async function (this: unknown, ...args: unknown[]) { inc(1); try { return await orig.apply(this, args); } finally { inc(-1); } };
}

/** The panel with two repositories A and B; A is selected in Source Control at the start. */
class PanelHarness {
  readonly a: FlowHarnessT = new FlowHarness();
  readonly b: FlowHarnessT = new FlowHarness();
  readonly posted: ToWebview[] = [];
  readonly errors: string[] = [];
  page!: WebviewPageT;
  private toHost: ((m: unknown) => void) | undefined;
  private onDispose: (() => void) | undefined;
  private readonly opened = new Emitter<unknown>();
  private readonly ui = new Map<unknown, Emitter>();
  panel: any;

  constructor(setup: (h: PanelHarness) => void) {
    setup(this);
    for (const [h, selected] of [[this.a, true], [this.b, false]] as const) {
      const r = h.repo as any;
      const e = new Emitter();
      this.ui.set(r, e);
      r.ui = { selected, onDidChange: e.event };
      r.state.onDidChange = new Emitter().event;
    }
  }

  makePanel() {
    return {
      webview: {
        html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: unknown) => u,
        onDidReceiveMessage: (l: (m: unknown) => void) => { this.toHost = l; return { dispose() {} }; },
        // Delivered asynchronously, as in VS Code: what the panel posts while the page is still being built (its `ready`)
        // reaches the page once it stands
        postMessage: async (m: ToWebview) => { this.posted.push(m); await null; this.page?.send(m); return true; },
      },
      onDidDispose: (l: () => void) => { this.onDispose = l; return { dispose() {} }; },
      onDidChangeViewState: () => ({ dispose() {} }),
      reveal() {}, title: '', iconPath: undefined, dispose() {},
    };
  }

  /** Opens Bonsai; the page says `ready` while it is built. Nothing is awaited: a read of A is running on return. */
  open(): void {
    building = this;
    const memory = new Map<string, unknown>();
    const git = {
      repositories: [this.a.repo, this.b.repo], git: { path: 'git' }, toGitUri: (u: unknown) => u,
      onDidOpenRepository: this.opened.event, onDidCloseRepository: new Emitter().event,
    };
    const ctx = { extensionUri: uri(path.join(__dirname, '..', '..')), globalState: { get: (k: string) => memory.get(k), update: async (k: string, v: unknown) => { memory.set(k, v); } } };
    BonsaiPanel.show(ctx as any, git as any);
    this.panel = BonsaiPanel.current;
    this.page = new WebviewPage(m => this.toHost?.(m));
  }

  /** The user clicks repository `h` in the Source Control view. */
  scm(h: FlowHarnessT): void {
    for (const x of [this.a, this.b]) (x.repo as any).ui.selected = x === h;
    this.ui.get(h.repo)!.fire();
  }

  /** A message as the view posts it (double-click on a branch posts `checkout`). */
  toHostFromView(m: unknown): void { this.toHost?.(m); }

  /** The Git extension opens one more repository (fires on its own while VS Code starts). */
  repositoryOpened(): void { this.opened.fire(undefined); }

  /** Waits until no read and no message is running, or a question waits for the user. */
  async settle(): Promise<void> {
    const until = Date.now() + 15000;
    let quiet = 0;
    while (quiet < 3) {
      await new Promise(r => setTimeout(r, 15));
      const busy = loads > 0 || (messages > 0 && !this.panel.prompts.open);
      quiet = busy ? 0 : quiet + 1;
      if (Date.now() > until) throw new Error('panel did not settle');
    }
  }

  dataAfterLastSwitch(): ToWebview[] {
    let i = -1;
    this.posted.forEach((m, j) => { if (m.type === 'repos') i = j; });
    return this.posted.slice(i + 1).filter(m => m.type === 'data');
  }

  /** Clicks an element if it is there (a fixed view may have closed the dialog). */
  clickIfThere(selector: string): boolean {
    const el = this.page.document.querySelector<HTMLElement>(selector);
    if (!el) return false;
    el.click();
    return true;
  }

  async dispose(): Promise<void> {
    await this.settle().catch(() => undefined);
    this.panel?.prompts.cancel();
    this.onDispose?.();
    this.page?.close();
    this.a.dispose();
    this.b.dispose();
    building = undefined;
  }
}

const read = (h: FlowHarnessT, rel: string) => readFileSync(path.join(h.t.dir, rel), 'utf8').replace(/\r\n/g, '\n');
const lastSubject = (h: FlowHarnessT) => h.t.git('log', '-1', '--format=%s').trim();

/** Both repositories: f.txt committed ("A: base" / "B: base"), a branch "feature" there, and f.txt changed locally. */
function twoRepos(h: PanelHarness) {
  for (const [x, n] of [[h.a, 'A'], [h.b, 'B']] as const) {
    x.t.commitFile('f.txt', `${n} committed\n`, `${n}: base`);
    x.t.git('branch', 'feature');
    x.t.write('f.txt', `${n} local work\n`);
    void x.repo.status(); // the Git extension knows the change
  }
}

describe('switching the repository (Source Control) while the view still shows the old one', () => {
  test('a read of A that was running does not reach the view after it switched to B', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      h.scm(h.b); // while the first read of A waits for Git
      await h.settle();
      const foreign = h.dataAfterLastSwitch()
        .map(m => m as Extract<ToWebview, { type: 'data' }>)
        .filter(m => m.commits.some(c => c.subject.startsWith('A:')))
        .map(m => `commits ${m.commits.map(c => c.subject).join(', ')}; unstaged ${m.unstaged.map(u => u.path).join(', ')}`);
      assert.deepEqual(foreign, [], 'packets of A after "repos: B"');
      assert.ok(h.page.rows().some(r => r.includes('B: base')), 'the view ends on B');
    } finally { await h.dispose(); }
  });

  test('the checkout dialog of A, confirmed with Discard after the switch, leaves the work in B alone', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      await h.settle();
      h.toHostFromView({ type: 'checkout', ref: 'feature' });
      await h.settle();
      assert.equal(h.page.$('#codlg').hidden, false, 'precondition: the dialog for A is open');
      h.scm(h.b);
      await h.settle();
      if (h.page.document.querySelector('#codlg:not([hidden]) [data-comode="discard"]')) {
        const radio = h.page.$<HTMLInputElement>('[data-comode="discard"]');
        radio.checked = true;
        radio.dispatchEvent(new h.page.dom.window.Event('change', { bubbles: true }));
        h.clickIfThere('#codlg:not([hidden]) [data-coact="checkout"]');
        await h.settle();
      }
      assert.equal(read(h.b, 'f.txt'), 'B local work\n', 'local change in B');
      assert.equal(h.b.t.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main', 'branch of B');
    } finally { await h.dispose(); }
  });

  test('a checkout dialog that A answers after the switch does not open over B', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      await h.settle();
      h.toHostFromView({ type: 'checkout', ref: 'feature' });
      h.scm(h.b); // before the host has answered with checkoutInfo
      await h.settle();
      const open = !h.page.$('#codlg').hidden;
      if (open) {
        const radio = h.page.$<HTMLInputElement>('[data-comode="discard"]');
        radio.checked = true;
        radio.dispatchEvent(new h.page.dom.window.Event('change', { bubbles: true }));
        h.clickIfThere('#codlg:not([hidden]) [data-coact="checkout"]');
        await h.settle();
      }
      assert.equal(read(h.b, 'f.txt'), 'B local work\n', `local change in B (dialog was ${open ? 'open over B' : 'closed'})`);
      assert.equal(open, false, 'checkout dialog of A over B');
    } finally { await h.dispose(); }
  });

  test('Amend ticked in A with its last message does not rewrite the last commit of B', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      await h.settle();
      const amend = h.page.$<HTMLInputElement>('#c-amend');
      amend.checked = true;
      amend.dispatchEvent(new h.page.dom.window.Event('change', { bubbles: true }));
      await h.settle();
      assert.equal(h.page.$<HTMLInputElement>('#c-subject').value, 'A: base', 'precondition: the box holds the message of A');
      h.scm(h.b);
      await h.settle();
      h.clickIfThere('#c-commit');
      await h.settle();
      assert.equal(lastSubject(h.b), 'B: base', 'last commit of B');
    } finally { await h.dispose(); }
  });

  test('the draft of the commit message in A is not shown in B', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      await h.settle();
      h.page.type('#c-subject', 'Fix the parser of A');
      h.scm(h.b);
      await h.settle();
      assert.equal(h.page.$<HTMLInputElement>('#c-subject').value, '', 'subject field in B');
    } finally { await h.dispose(); }
  });

  test('a view packet that A sends after the switch does not leave A on screen', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      h.scm(h.b);
      // What the view shows right after each packet that came after "repos: B"
      const shown: string[] = [];
      const send = h.page.send.bind(h.page);
      h.page.send = m => { send(m); if (m.type === 'data') shown.push(h.page.rows().join(' | ')); };
      await h.settle();
      assert.deepEqual(shown.filter(s => s.includes('A: base')), [], 'the graph of A under the name of B');
    } finally { await h.dispose(); }
  });

  test('a message the view sent for A before it heard of the switch is not run in B', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      await h.settle();
      h.scm(h.b);
      // On its way while the host switched: stamped with the repository the view showed
      h.toHostFromView({ type: 'checkoutWith', ref: 'feature', mode: 'discard', root: h.a.t.dir });
      h.toHostFromView({ type: 'stage', paths: ['f.txt'], root: h.a.t.dir });
      await h.settle();
      assert.equal(read(h.b, 'f.txt'), 'B local work\n', 'local change in B');
      assert.equal(h.b.t.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main', 'branch of B');
      assert.equal(h.b.t.git('diff', '--cached', '--name-only').trim(), '', 'index of B');
      assert.equal(read(h.a, 'f.txt'), 'A local work\n', 'A is not touched either');
    } finally { await h.dispose(); }
  });

  // Control: the view is not reset when `repos` names the same repository again
  test('control: another repository opening (same selection) keeps draft and dialog', async () => {
    const h = new PanelHarness(twoRepos);
    try {
      h.open();
      await h.settle();
      h.page.type('#c-subject', 'Fix the parser of A');
      h.toHostFromView({ type: 'checkout', ref: 'feature' });
      await h.settle();
      h.repositoryOpened();
      await h.settle();
      assert.equal(h.page.$<HTMLInputElement>('#c-subject').value, 'Fix the parser of A');
      assert.equal(h.page.$('#codlg').hidden, false);
    } finally { await h.dispose(); }
  });
});

// The panel runs every message at once (`onDidReceiveMessage` in panel.ts), nothing orders the writes, so the checkout
// follows its own stash by hash. The interleaving is forced here through `progress`, which the panel wraps around the
// slow step (a checkout with a post-checkout hook, LFS, a large tree).
describe('a stash made while "checkout with stash and reapply" is switching', () => {
  test('the checkout brings back its own stash, not the newest one', async () => {
    const h = new FlowHarness();
    try {
      h.t.commitFile('f.txt', 'base\n', 'base');
      h.t.git('branch', 'other');
      h.t.write('f.txt', 'mine\n');
      await h.repo.status();
      const ctx = {
        ...h.ctx,
        progress: async <T>(title: string, fn: () => Promise<T>): Promise<T> => {
          if (title.startsWith('Checkout')) {
            // Meanwhile: a new file, stashed with "Stash 1 File…" (message stashFiles)
            h.t.write('n.txt', 'new\n');
            await h.repo.status();
            await handleRepoMessage({ type: 'stashFiles', paths: ['n.txt'], message: 'own' }, ctx);
          }
          return fn();
        },
      };
      await handleRepoMessage({ type: 'checkoutWith', ref: 'other', mode: 'stash' }, ctx).catch(e => h.ui.errors.push(String(e)));
      const stashes = h.t.git('stash', 'list', '--format=%s').split('\n').filter(Boolean);
      assert.equal(read(h, 'f.txt'), 'mine\n', 'the change that was stashed for the checkout is back');
      assert.deepEqual(stashes, ['On main: own'], 'stash list');
    } finally { h.dispose(); }
  });
});
