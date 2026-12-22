import { rmSync } from 'fs';
import * as path from 'path';
import { Status, type Change, type Repository } from '../git/git';
import { GitService } from '../git/gitService';
import type { Trace } from '../git/gitRunner';
import type { MessageCtx } from '../window/messages';
import type { CheckoutInfo, CheckoutMode, PullAnswer, PullInfo, ToWebview } from '../window/protocol';
import type { CheckoutUi, PickItem, PullUi, Ui } from '../window/ui';
import { TestRepo } from './helpers';

/** A Ui that answers from fields instead of asking, and notes what it was asked. */
export class ScriptedUi implements Ui, CheckoutUi, PullUi {
  /** One line per question: `confirm: <message>`, `choose: <message>`, … */
  asked: string[] = [];
  informed: { message: string; detail: string }[] = [];
  errors: string[] = [];
  /** The labels of the items of the last pick or pickMany, or the buttons of the last choose. */
  offered: string[] = [];
  /** The detail of the last confirm or choose. */
  detail: string | undefined;
  confirmAnswer = true;
  chooseAnswer: (buttons: string[]) => string | undefined = b => b[0];
  inputAnswer: string | undefined = 'answer';
  saveAnswer: string | undefined;
  pickAnswer: (items: PickItem[]) => PickItem | undefined = items => items[0];
  /** Default: the boxes as they come pre-ticked. */
  pickManyAnswer: (items: PickItem[]) => PickItem[] | undefined = items => items.filter(i => i.picked);

  /** The button texts of the last confirm: the yes, and the way back (undefined: the standard one). */
  confirmButtons: { action: string; back?: string } | undefined;
  async confirm(message: string, action: string, detail?: string, back?: string) {
    this.asked.push(`confirm: ${message}`);
    this.confirmButtons = { action, back };
    this.detail = detail;
    return this.confirmAnswer;
  }
  async choose(message: string, buttons: string[], detail?: string) {
    this.asked.push(`choose: ${message}`);
    this.offered = buttons;
    this.detail = detail;
    return this.chooseAnswer(buttons);
  }
  /** What the checkout dialog showed last, and what it answers (undefined: cancelled); it may change the repository first, as the user can while the dialog is open. */
  checkoutInfo: CheckoutInfo | undefined;
  checkoutAnswer: (info: CheckoutInfo) => CheckoutMode | undefined | Promise<CheckoutMode | undefined> = () => 'keep';
  async checkout(info: CheckoutInfo) {
    this.asked.push(`checkout: ${info.ref}`);
    this.checkoutInfo = info;
    return this.checkoutAnswer(info);
  }
  /**
   * Every time the pull dialog was asked, what it showed; and what it answers (undefined: cancelled). The answer may change
   * the repository first, as the user can while the dialog is open, and may choose another remote or branch, which asks again.
   */
  pullInfos: PullInfo[] = [];
  /** Whether each of those asks was the second look at a choice made in the open dialog. */
  pullUpdates: boolean[] = [];
  pullAnswer: (info: PullInfo) => PullAnswer | undefined | Promise<PullAnswer | undefined> = info =>
    ({ pull: { remote: info.remote, branch: info.branch ?? '', rebase: info.last?.rebase ?? info.rebase, stash: info.last?.stash ?? false } });
  async pull(info: PullInfo, update = false) {
    this.asked.push(`pull: ${info.remote}/${info.branch ?? ''}`);
    this.pullInfos.push(info);
    this.pullUpdates.push(update);
    return this.pullAnswer(info);
  }
  /** The files the last conflict dialog named. */
  conflictFiles: string[] = [];
  async conflicts(output: string, files: string[]) {
    this.asked.push('conflicts');
    this.informed.push({ message: 'conflicts', detail: output });
    this.conflictFiles = files;
  }
  error(message: string) { this.errors.push(message); }
  /** The hints shown with `info`. */
  notes: string[] = [];
  info(message: string) { this.notes.push(message); }
  /** The titles of the live outputs that were opened, and what was written to them. */
  liveTitles: string[] = [];
  liveText = '';
  liveOutput(title: string) {
    this.liveTitles.push(title);
    this.liveText = '';
    return (text: string) => { this.liveText += text; };
  }
  /** Whether discarded untracked files go to the trash, whether that fails, and what went there. */
  trashAnswer = true;
  trashFails = false;
  trashed: string[] = [];
  trashes() { return this.trashAnswer; }
  async trash(files: string[]) {
    if (this.trashFails) throw new Error('no trash here');
    for (const f of files) { rmSync(f, { recursive: true }); this.trashed.push(f); }
  }
  async saveFile(defaultPath: string) {
    this.asked.push(`save: ${defaultPath}`);
    return this.saveAnswer;
  }
  async input(prompt: string) {
    this.asked.push(`input: ${prompt}`);
    return this.inputAnswer;
  }
  /** Title and placeholder of the last pick or pickMany: where the dry run names the files that would conflict. */
  pickOptions: { title?: string; placeHolder?: string } = {};
  async pick<T extends PickItem>(items: T[], options: { title?: string; placeHolder?: string } = {}) {
    this.pickOptions = options;
    this.asked.push('pick');
    this.offered = items.map(i => i.label);
    return this.pickAnswer(items) as T | undefined;
  }
  async pickMany<T extends PickItem>(items: T[]) {
    this.asked.push('pickMany');
    this.offered = items.map(i => i.label);
    return this.pickManyAnswer(items) as T[] | undefined;
  }
}

const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

/**
 * The part of VS Code's Repository the flows use, backed by the real repository in `t`. `state` is read from
 * `git status` whenever `status()` runs, as the Git extension does.
 */
export class FakeRepo {
  readonly rootUri: { fsPath: string };
  state = { HEAD: undefined as { name?: string; upstream?: unknown } | undefined, remotes: [] as { name: string; fetchUrl?: string }[],
    indexChanges: [] as Change[], workingTreeChanges: [] as Change[], mergeChanges: [] as Change[], untrackedChanges: [] as Change[],
    submodules: [] as { name: string; path: string; url: string }[] };

  constructor(private readonly t: TestRepo) {
    this.rootUri = { fsPath: t.dir };
    this.refreshSync();
  }

  private change(rel: string, status: Status, renamedFrom?: string): Change {
    const uri = { fsPath: path.join(this.t.dir, rel) };
    // As in the Git extension: a rename has the old file as originalUri and the new one as renameUri
    return renamedFrom
      ? { uri, originalUri: { fsPath: path.join(this.t.dir, renamedFrom) }, renameUri: uri, status } as unknown as Change
      : { uri, originalUri: uri, renameUri: undefined, status } as unknown as Change;
  }

  private refreshSync() {
    const s = this.state;
    s.indexChanges = []; s.workingTreeChanges = []; s.mergeChanges = []; s.untrackedChanges = [];
    const branch = this.t.tryGit('rev-parse', '--abbrev-ref', 'HEAD');
    // A detached HEAD has no name, as in vscode.git (git says "HEAD")
    s.HEAD = { name: branch.code === 0 && branch.out.trim() !== 'HEAD' ? branch.out.trim() : undefined };
    for (const line of this.t.git('status', '--porcelain').split('\n').filter(Boolean)) {
      const xy = line.slice(0, 2), rel = line.slice(3);
      if (xy === '??') s.untrackedChanges.push(this.change(rel, Status.UNTRACKED));
      else if (UNMERGED.has(xy)) s.mergeChanges.push(this.change(rel, Status.BOTH_MODIFIED));
      else if (xy[0] === 'R') {
        const [from, to] = rel.split(' -> ');
        s.indexChanges.push(this.change(to, Status.INDEX_RENAMED, from));
        if (xy[1] !== ' ') s.workingTreeChanges.push(this.change(to, Status.MODIFIED));
      } else {
        if (xy[0] !== ' ') s.indexChanges.push(this.change(rel, xy[0] === 'A' ? Status.INDEX_ADDED : xy[0] === 'D' ? Status.INDEX_DELETED : Status.INDEX_MODIFIED));
        if (xy[1] !== ' ') s.workingTreeChanges.push(this.change(rel, xy[1] === 'D' ? Status.DELETED : Status.MODIFIED));
      }
    }
  }

  async status() { this.refreshSync(); }
  async add(paths: string[]) { this.t.git('add', '--', ...paths); this.refreshSync(); }
  async revert(paths: string[]) { this.t.git('reset', '-q', '--', ...paths); this.refreshSync(); }
  /**
   * As the installed vscode.git runs it: untracked files to the trash (here: deleted), the other changes of the working
   * tree to `git checkout -q -- <paths>`, without --literal-pathspecs; paths in neither list are left alone. Bonsai
   * discards on its own (flows.ts, discardFiles); this is here so that nothing that calls it gets more than the real one.
   */
  async clean(paths: string[]) {
    const status = new Map([...this.state.workingTreeChanges, ...this.state.untrackedChanges].map(c => [c.uri.fsPath, c.status]));
    const tracked: string[] = [];
    for (const p of paths) {
      const st = status.get(p);
      if (st === Status.UNTRACKED) rmSync(p, { recursive: true });
      else if (st !== undefined) tracked.push(path.relative(this.t.dir, p));
    }
    if (tracked.length) this.t.git('checkout', '-q', '--', ...tracked);
    this.refreshSync();
  }
  async commit(message: string, opts?: { amend?: boolean }) {
    this.t.git('commit', '-q', ...(opts?.amend ? ['--amend'] : []), '-m', message);
    this.refreshSync();
  }
  async checkout(ref: string) { this.t.git('checkout', '-q', ref); this.refreshSync(); }
  async createBranch(name: string, checkout: boolean, ref?: string) {
    this.t.git(...(checkout ? ['checkout', '-q', '-b', name] : ['branch', name]), ...(ref ? [ref] : []));
    this.refreshSync();
  }
  async createStash(o?: { message?: string; includeUntracked?: boolean }) {
    this.t.git('stash', 'push', '-q', ...(o?.includeUntracked ? ['-u'] : []), ...(o?.message ? ['-m', o.message] : []));
    this.refreshSync();
  }
  async dropStash(index = 0) { this.t.git('stash', 'drop', '-q', `stash@{${index}}`); }
  fetch = async () => undefined;
  pull = async () => undefined;
  push = async () => undefined;
}

/** A temporary repository with everything a flow needs: service, repository, scripted dialogs, a recorder for replies. */
export class FlowHarness {
  readonly t = new TestRepo();
  readonly repo = new FakeRepo(this.t);
  readonly ui = new ScriptedUi();
  /** Called after every Git command of the service, as the panel's activity log is. */
  trace: Trace | undefined;
  readonly svc = new GitService('git', this.repo as unknown as Repository, (args, stdout, stderr, ok) => this.trace?.(args, stdout, stderr, ok));
  readonly posted: ToWebview[] = [];
  /** What the flows remember between runs (VS Code keeps it in globalState). */
  readonly memory = new Map<string, unknown>();
  /** How many calls went through the Git extension API wrapper. */
  apiCalls = 0;

  get ctx(): MessageCtx {
    return {
      ui: this.ui, svc: this.svc, repo: this.repo as unknown as Repository,
      api: call => { this.apiCalls++; return call; },
      progress: (_title, fn) => fn(),
      post: m => { this.posted.push(m); },
      memory: { get: key => this.memory.get(key), set: async (key, value) => { this.memory.set(key, value); } },
    };
  }

  dispose() { this.t.dispose(); }
}
