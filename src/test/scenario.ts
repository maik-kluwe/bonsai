import { execFileSync } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import { ActivityLog, ActivityRecorder, describeAction, formatCommand, isWriteCommand } from '../activityLog';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import type { FetchOptions, Repository } from '../git';
import { handleRepoMessage, isRepoMessage, READ_ONLY_TYPES, UNBOUND_TYPES } from '../messages';
import { sameRoot } from '../paths';
import { readLocalDiff, readSnapshot } from '../readSnapshot';
import { Prompts } from '../prompts';
import { DETAILS_TO_HOST_TYPES, REFS_TO_HOST_TYPES, sanitizeLook, sanitizeRevealTarget, sanitizeSelection, type DetailsSelection, type LookState, type ToHost, type ToWebview } from '../protocol';
import { targets, type Surface } from '../routing';
import { refsData } from '../snapshot';
import { WebviewPage } from './dom';
import { FlowHarness } from './flowHarness';
import { lines } from './helpers';

/**
 * The whole path of a user action without VS Code: the real view (jsdom) posts a message, the real handlers run it
 * against a real temporary repository, and the answer, a fresh snapshot among it, goes back into the view.
 * What this leaves out is `panel.ts` itself (the Git extension's API, VS Code's own dialogs, the caches): the smoke
 * tests in the real VS Code cover that.
 */
export class Scenario {
  readonly h = new FlowHarness();
  page: WebviewPage;
  /** Messages of the view that only the window itself would answer: copy, open an editor and so on. */
  readonly windowMessages: ToHost[] = [];
  private pending: Promise<void>[] = [];
  /** What the panel keeps of this session, and the action that is running: the same parts, put together as in panel.ts. */
  private readonly activity = new ActivityLog();
  private readonly current = new AsyncLocalStorage<ActivityRecorder | undefined>();
  private readonly extra: string[] = [];

  /** How many commits the view has asked for; `loadMore` raises it by `step`, as the panel does with `bonsai.maxCommits`. */
  limit: number;
  private readonly step: number;

  /** The questions the view is asked in its own windows (`dialogs: true`); otherwise `h.ui` answers from a script. */
  private readonly prompts = new Prompts(m => { this.send(m); this.asked(); });
  private asked: () => void = () => {};

  constructor(opts: { logLimit?: number; dialogs?: boolean } = {}) {
    if (opts.dialogs) Object.assign(this.h.ui, this.prompts.ui);
    this.limit = this.step = opts.logLimit ?? 1000;
    this.h.trace = (args, stdout, stderr, ok) => {
      if (!isWriteCommand(args)) return;
      this.current.getStore()?.commands.push({ command: formatCommand(args), output: [stdout, stderr].filter(x => x.trim()).join('\n'), ok });
    };
    this.page = new WebviewPage(m => this.post(m));
    // A conflict dialog reaches the view as a message, as in the panel
    const conflicts = this.h.ui.conflicts.bind(this.h.ui);
    this.h.ui.conflicts = async (output, files) => { await conflicts(output, files); this.page.send({ type: 'conflicts', files, output }); };
  }

  /**
   * The view of the refs (media/refsview.js), once `openRefs` made it. It gets what the controller sends a list of the
   * refs (routing.ts), and of what it sends only what such a list may send runs (`REFS_TO_HOST_TYPES`).
   */
  refs: WebviewPage | undefined;
  /** Messages of the view of the refs that the controller would ignore. */
  readonly refused: ToHost[] = [];

  /**
   * Opens the view of the refs next to the graph view, or loads it anew with what it kept (`saved`); the graph view
   * hears that it shows.
   */
  async openRefs(saved?: Record<string, unknown>): Promise<WebviewPage> {
    this.refs?.close();
    this.refs = new WebviewPage(m => this.post(m, 'refs'), 'refs', saved);
    this.deliver({ type: 'refsView', shown: true }, [this.graphSurface]);
    await this.settle();
    return this.refs;
  }

  /** The view of the refs is gone (or hidden): the graph view hears that it cannot be seen. */
  async closeRefs(): Promise<void> {
    this.refs?.close();
    this.refs = undefined;
    this.deliver({ type: 'refsView', shown: false }, [this.graphSurface]);
    await this.settle();
  }

  /**
   * The details tab (media/detailsview.js), once the graph view's button (`openDetails`) or `openDetails` here made it.
   * It gets what the controller sends a details tab, and of what it sends only what it may send runs
   * (`DETAILS_TO_HOST_TYPES`).
   */
  details: WebviewPage | undefined;
  /** What the graph view has selected last (`selection`), as the controller keeps it. */
  selection: DetailsSelection | null = null;
  /** The look the views saved last (`saveLook`), as the controller keeps it. */
  look: LookState | undefined;

  /** Opens the details tab, or loads it anew with what it kept (`saved`); the graph view hears that it shows. */
  async openDetails(saved?: Record<string, unknown>): Promise<WebviewPage> {
    const page = this.makeDetails(saved);
    await this.settle();
    return page;
  }

  /** The user closes the details tab: the graph view hears that it is gone. */
  async closeDetails(): Promise<void> {
    this.dropDetails();
    await this.settle();
  }

  private makeDetails(saved?: Record<string, unknown>): WebviewPage {
    this.details?.close();
    const page = this.details = new WebviewPage(m => this.post(m, 'details'), 'details', saved);
    this.deliver({ type: 'detailsTab', shown: true }, [this.graphSurface]);
    return page;
  }

  private dropDetails() {
    this.details?.close();
    this.details = undefined;
    this.deliver({ type: 'detailsTab', shown: false }, [this.graphSurface]);
  }

  /** The pages as the controller sees them (`Surface`), the same object for a page every time: where `targets` sends a message. */
  private readonly graphSurface: Surface = { kind: 'graph', visible: true, post: m => this.page.send(m) };
  private readonly refsSurface: Surface = { kind: 'refs', visible: true, post: m => this.refs?.send(m) };
  private readonly detailsSurface: Surface = { kind: 'details', visible: true, post: m => this.details?.send(m) };
  private surfaces(): Surface[] {
    return [this.graphSurface, ...(this.refs ? [this.refsSurface] : []), ...(this.details ? [this.detailsSurface] : [])];
  }
  /** The surface whose message is being handled; its answers go back there (`origin` in controller.ts). */
  private readonly origin = new AsyncLocalStorage<Surface | undefined>();

  /** A message of the view. An answer goes straight to the question that waits, so that `settle` sees what follows. */
  private post(stamped: ToHost, from: Surface['kind'] = 'graph'): void {
    if (from === 'refs' && !REFS_TO_HOST_TYPES.includes(stamped.type)) { this.refused.push(stamped); return; }
    if (from === 'details' && !DETAILS_TO_HOST_TYPES.includes(stamped.type)) { this.refused.push(stamped); return; }
    // The view names the repository it shows (`root`); as the panel, drop what was meant for another one, then read the
    // message without the stamp
    if (stamped.root !== undefined && !UNBOUND_TYPES.includes(stamped.type) && !sameRoot(stamped.root, this.h.t.dir)) return;
    const { root: _stamp, ...rest } = stamped;
    const m = (stamped.type === 'selectRepo' ? stamped : rest) as ToHost;
    const surface = from === 'refs' ? this.refsSurface : from === 'details' ? this.detailsSurface : this.graphSurface;
    if (m.type === 'answer') this.prompts.answer(m.id, m.value);
    else this.pending.push(this.origin.run(surface, () => this.receive(m)));
  }

  /** An answer goes out stamped with its repository, as the panel does (`RepoStamp`); `posted` keeps it as the handlers made it. */
  private send(m: ToWebview) {
    this.h.posted.push(m);
    this.deliver(m);
  }

  /** To the pages `targets` names (routing.ts), as the controller sends: an answer to the page that asked, or to `to`. */
  private deliver(m: ToWebview, to?: Surface[]) {
    const out = m.type === 'repos' || m.type === 'activity' || m.type === 'look' || m.type === 'detailsTab' || m.type === 'refsView' ? m : { ...m, root: this.h.t.dir };
    for (const surface of to ?? targets(m, this.surfaces(), this.origin.getStore())) surface.post(out);
  }

  /** The data packet, and its refs for the view of the refs (`postData` in controller.ts). */
  private async snapshot() {
    const snapshot = await readSnapshot(this.h.svc, this.h.repo as unknown as Repository, this.limit);
    this.send(snapshot);
    this.deliver(refsData(snapshot));
  }

  /** What the panel does with a message of the view. */
  private async receive(m: ToHost): Promise<void> {
    await null; // the view says `ready` while it is still being built, before `page` is assigned
    const desc = describeAction(m);
    if (!desc) return this.handle(m);
    const rec = new ActivityRecorder();
    try {
      await this.current.run(rec, () => this.handle(m, rec));
    } finally {
      if (this.activity.record(desc, path.basename(this.h.t.dir), rec)) this.send({ type: 'activity', entries: this.activity.entries });
    }
  }

  private async handle(m: ToHost, rec?: ActivityRecorder): Promise<void> {
    try {
      const repos: ToWebview = { type: 'repos', repos: [{ root: this.h.t.dir, name: path.basename(this.h.t.dir) }], selected: this.h.t.dir };
      const from = this.origin.getStore();
      if (m.type === 'ready' && from?.kind === 'details') {
        // As the controller: the repositories, the look and the selection, no read
        this.deliver(repos, [from]);
        this.deliver({ type: 'look', look: this.look }, [from]);
        this.send({ type: 'selection', selection: this.selection });
      } else if (m.type === 'ready') {
        this.send(repos);
        if (this.details) this.deliver({ type: 'detailsTab', shown: true }, [this.graphSurface]);
        if (this.refs) this.deliver({ type: 'refsView', shown: true }, [this.graphSurface]);
        await this.snapshot();
      } else if (m.type === 'selection') {
        this.selection = sanitizeSelection(m.selection);
        this.send({ type: 'selection', selection: this.selection });
      } else if (m.type === 'openDetails') {
        if (!this.details) this.makeDetails();
      } else if (m.type === 'closeDetails') {
        this.dropDetails();
      } else if (m.type === 'saveLook') {
        this.look = sanitizeLook(m.look);
        if (from?.kind === 'graph' && this.details) this.deliver({ type: 'look', look: this.look }, [this.detailsSurface]);
      } else if (m.type === 'refresh' || m.type === 'loadMore') {
        if (m.type === 'loadMore') this.limit += this.step;
        await this.h.repo.status();
        await this.snapshot();
      } else if (m.type === 'loadDiff') {
        const merge = await this.h.svc.mergeState();
        this.send(await readLocalDiff(this.h.svc, this.h.repo as unknown as Repository, m.path, m.staged, m.context, merge?.hash));
      } else if (isRepoMessage(m)) {
        const api = <T>(call: Promise<T>): Promise<T> => { if (rec) rec.api = true; return call; };
        await handleRepoMessage(m, { ...this.h.ctx, api, post: msg => this.send(msg) });
        if (!READ_ONLY_TYPES.includes(m.type)) { await this.h.repo.status(); await this.snapshot(); }
      } else if (m.type === 'activity') {
        this.send({ type: 'activity', entries: this.activity.entries });
      } else if (m.type === 'reveal') {
        // The view of the refs asks the graph view to show something; the graph view here is always open and ready
        const target = sanitizeRevealTarget(m.target);
        if (target) this.send({ type: 'reveal', target });
      } else {
        this.windowMessages.push(m);
      }
    } catch (e) {
      if (rec) rec.error ??= String((e as Error).message ?? e);
      this.h.ui.errors.push(String((e as Error).message ?? e));
      // As the panel: the view waits for the answer of a question that only reads
      if ((READ_ONLY_TYPES as readonly string[]).includes(m.type)) this.send({ type: 'error', message: String((e as Error).message ?? e) });
    }
  }

  /**
   * Wait until the host has answered everything the view posted, and what that set off in turn, or until it waits for
   * the user to answer a question.
   */
  async settle(): Promise<void> {
    while (this.pending.length && !this.prompts.open) {
      const asked = new Promise<boolean>(resolve => { this.asked = () => resolve(false); });
      if (await Promise.race([this.pending[0].then(() => true), asked])) this.pending.shift();
    }
  }

  /** The view has started (it asks for its data on its own) and the host has answered. */
  async open(): Promise<this> {
    await this.settle();
    return this;
  }

  /**
   * The page is loaded anew, as when its tab moves to another window: the host stays as it is, the new page starts
   * with what the old one kept (`getState`) and says `ready` again.
   */
  async reload(): Promise<this> {
    const state = this.page.state;
    this.page.dom.window.close();
    this.prompts.cancel(); // as the panel does when the new page says `ready`
    this.page = new WebviewPage(m => this.post(m), 'main', state);
    return this.open();
  }

  /** Typing into a field, and the host's answer to it. */
  async type(selector: string, value: string): Promise<void> {
    this.page.type(selector, value);
    await this.settle();
  }

  /** Choosing an entry of a list, and the host's answer to it. */
  async select(selector: string, value: string): Promise<void> {
    this.page.select(selector, value);
    await this.settle();
  }

  /** A key in a field, and the host's answer to it. */
  async key(selector: string, key: string, init: KeyboardEventInit = {}): Promise<void> {
    this.page.key(selector, key, init);
    await this.settle();
  }

  /** A right click, and the host's answer to it. */
  async rightClick(selector: string): Promise<void> {
    this.page.rightClick(selector);
    await this.settle();
  }

  /** Drag one element onto another, and the host's answer to it. */
  async drag(from: string, onto: string): Promise<void> {
    this.page.drag(from, onto);
    await this.settle();
  }

  /** The entries of the context menu that is open. */
  menuEntries(): string[] {
    return [...this.page.document.querySelectorAll('#menu .mi')].map(e => (e.textContent ?? '').trim());
  }

  /** Click the entry of the open context menu whose text matches. */
  async menu(label: RegExp): Promise<void> {
    const entry = [...this.page.document.querySelectorAll<HTMLElement>('#menu .mi')].find(e => label.test(e.textContent ?? ''));
    if (!entry) throw new Error(`no menu entry ${label}; the menu has: ${this.menuEntries().join(' | ')}`);
    await this.click(`#menu .mi[data-i="${entry.dataset.i}"]`);
  }

  /** Right click on something and choose an entry of its menu. */
  async rightClickAndChoose(selector: string, label: RegExp): Promise<void> {
    await this.rightClick(selector);
    await this.menu(label);
  }

  /** A click, and the host's answer to it. */
  async click(selector: string, init: MouseEventInit = {}): Promise<void> {
    this.page.click(selector, init);
    await this.settle();
  }

  /**
   * Give the work repository a server and a colleague who pushes. The work repository starts on main with a.txt and
   * b.txt (30 lines each), both pushed.
   */
  withServer(): this {
    const { t, repo } = this.h;
    const server = mkdtempSync(path.join(tmpdir(), 'bonsai-server-'));
    const colleague = mkdtempSync(path.join(tmpdir(), 'bonsai-colleague-'));
    this.extra.push(server, colleague);
    execFileSync('git', ['-C', server, 'init', '-q', '--bare', '-b', 'main']);
    t.git('remote', 'add', 'origin', server);
    t.write('a.txt', lines(30));
    t.write('b.txt', lines(30));
    t.commit('base');
    t.git('push', '-q', '-u', 'origin', 'main');
    execFileSync('git', ['clone', '-q', server, colleague], { stdio: 'ignore' });
    for (const [k, v] of [['user.email', 'colleague@example.com'], ['user.name', 'Colleague'], ['commit.gpgsign', 'false']]) {
      execFileSync('git', ['-C', colleague, 'config', k, v]);
    }
    this.colleagueDir = colleague;
    this.serverDir = server;
    repo.state.remotes = [{ name: 'origin' }];
    void repo.status(); // the fake only learns the branch name now that there is a commit
    // What the Git extension's fetch does with the options the flows pass
    repo.fetch = (async (o?: FetchOptions) => {
      t.git('fetch', '-q', ...(o?.all ? ['--all'] : o?.remote ? [o.remote] : []), ...(o?.prune ? ['--prune'] : []));
    }) as typeof repo.fetch;
    return this;
  }

  private colleagueDir = '';
  /** The bare repository that plays the server. */
  serverDir = '';

  /** A Git command in the server. */
  server(...args: string[]): string {
    return execFileSync('git', ['-C', this.serverDir, ...args], { encoding: 'utf8' }).trim();
  }

  /**
   * A second server as another remote of the work repository, with main pushed and fetched. Returns its directory
   * (removed with the scenario). After `withServer`.
   */
  withRemote(name: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'bonsai-server-'));
    this.extra.push(dir);
    execFileSync('git', ['-C', dir, 'init', '-q', '--bare', '-b', 'main']);
    this.h.t.git('remote', 'add', name, dir);
    this.h.t.git('push', '-q', name, 'main');
    this.h.t.git('fetch', '-q', name);
    this.h.repo.state.remotes.push({ name });
    return dir;
  }

  /** The colleague changes one line of a file and pushes, to main or to another branch (made from their main). */
  colleaguePushes(file: string, line: number, text: string, branch = 'main'): void {
    const git = (...a: string[]) => execFileSync('git', ['-C', this.colleagueDir, ...a], { stdio: 'ignore' });
    if (branch !== 'main') {
      try { git('checkout', '-q', branch); } catch { git('checkout', '-q', '-b', branch, 'main'); }
    }
    const rows = lines(30).split('\n');
    rows[line - 1] = text;
    writeFileSync(path.join(this.colleagueDir, file), rows.join('\n'));
    git('commit', '-q', '-am', `colleague changes ${file}`);
    git('push', '-q', 'origin', branch);
    if (branch !== 'main') git('checkout', '-q', 'main');
  }

  /** A local change to one line of a tracked file, not committed. */
  editLocally(file: string, line: number, text: string): void {
    const rows = lines(30).split('\n');
    rows[line - 1] = text;
    this.h.t.write(file, rows.join('\n'));
  }

  dispose(): void {
    this.page.close();
    this.refs?.close();
    this.details?.close();
    this.h.dispose();
    for (const d of this.extra) rmSync(d, { recursive: true, force: true });
  }
}
