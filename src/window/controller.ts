import * as vscode from 'vscode';
import * as path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import type { API, Change, Repository } from '../git/git';
import { GitService, type CommitInfo, type MergeState, type RefInfo } from '../git/gitService';
import { preferredRepo, sameRepo, sameRoot } from '../shared/paths';
import type { ChangeItem } from '../git/changes';
import { changeItems, readLocalDiff, remoteFields } from './readSnapshot';
import { avatarHashes } from '../data/avatars';
import { buildSnapshot, mergeInfo, refsData, snapshotSignature, type MergeInfo, type Snapshot } from '../data/snapshot';
import { coalesced } from './coalesced';
import {
  DETAILS_TO_HOST_TYPES, REFS_TO_HOST_TYPES, isToHost, sanitizeLook, sanitizeRevealTarget, sanitizeSelection, type DetailsSelection, type RevealTarget, type ToHost, type ToWebview,
} from './protocol';
import { Dispatcher, currentAction, recordCommand, viaApi } from './dispatch';
import { changeView, commitDiffRefs, compareRefs, type DiffSide } from '../git/diffTargets';
import { apiErrorMessage } from '../git/operations';
import { Prompts } from './prompts';
import { findChange } from './flows';
import { vscodeUi } from './ui';
import { t } from '../shared/i18n';
import { openInteractiveRebase } from '../views/rebasePanel';
import { ActivityLog, describeAction } from './activityLog';
import { targets, type Surface } from './routing';

/** Where the host keeps the look of the diff toolbar (globalState). */
const LOOK_KEY = 'bonsai.diffLook';

/** What only the graph view shows of an action: its questions and its dialogs. */
const DIALOGS: readonly ToWebview['type'][] = ['ask', 'pushResult', 'conflicts'];

/** The repository that was shown when the message being handled arrived; its answers and questions are about that one. */
const messageRepo = new AsyncLocalStorage<Repository | undefined>();

/** The surface that sent the message being handled; its answers go back there (`targets` in routing.ts). */
const origin = new AsyncLocalStorage<Surface | undefined>();

/** Kept when the panel is closed and reopened; gone when the window reloads. */
const activity = new ActivityLog();

/** Refs and HEAD are part of the key, so they stay as true as the commits. */
interface LoadedLog {
  key: string;
  commits: CommitInfo[];
  refs: RefInfo[];
  head: string | undefined;
}

/**
 * Everything of Bonsai that is not the window: the shown repository, the reads and their caches, the messages of the
 * views, their questions and the activity log. It sends through the attached {@link Surface}s, which message to which
 * by `targets` (routing.ts), and knows no webview.
 */
export class BonsaiController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private repoListeners: vscode.Disposable[] = [];
  private stateListener: vscode.Disposable | undefined;
  private repo: Repository | undefined;
  private followScm = true;
  /** The open question of an action, asked in the view. */
  private readonly prompts = new Prompts(m => this.post(m));
  /** The file that was open when Bonsai was opened; it says which repository to start with. */
  private startFile = vscode.window.activeTextEditor?.document.uri;
  /** The selection in the Source Control view has changed since: from then on the shown repository stays. */
  private followed = false;
  private refreshTimer: NodeJS.Timeout | undefined;
  /** Log cache: only reload when refs/HEAD changed (status events fire on every save). */
  private logCache: LoadedLog | undefined;
  /** How many commits the log may load; grows by `bonsai.maxCommits` each time the list is scrolled to its end. */
  private logLimit = 0;
  /** Merge in progress as of the last refresh (for the cards in the conflict diff). */
  private merge: MergeState | undefined;
  /** Signature of the last sent data packet; identical packets (e.g. after merely saving a file) are skipped, the view only reads its diff again. */
  private lastSig: string | undefined;
  /** Opt-in to Gravatar, read when the panel opens, as the page reads it for its security policy. */
  private gravatar = vscode.workspace.getConfiguration('bonsai').get<boolean>('gravatar', false);
  /** The views that show it. */
  private readonly surfaces = new Set<Surface>();
  /** The title of the tab, given to every surface that has one, also to one attached later. */
  private title = 'Bonsai';
  /** The name of the repository shown, for a surface that has no room for the whole title. */
  private repoName: string | undefined;
  /** The graph surfaces whose page said `ready`: a `reveal` goes out once one of them is there. */
  private readonly readyGraphs = new Set<Surface>();
  /** The last `reveal` of a list of the refs that no ready graph could take yet, and the repository it is about. */
  private pendingReveal: { msg: ToWebview; repo: Repository | undefined } | undefined;
  /** Questions and dialogs of an action a list of the refs started, held until the graph opened for them is ready. */
  private heldDialogs: { msg: ToWebview; repo: Repository | undefined }[] = [];
  /**
   * Opens the graph view, or brings it to the front (the extension sets it): a list of the refs asked to show
   * something, or one of its actions asks a question, and no graph is visible. `preserveFocus` for a `reveal`, so the
   * focus stays in the list; a question takes it.
   */
  openGraph: ((preserveFocus?: boolean) => void) | undefined;
  /** Opens the details tab or brings it to the front, and closes it (the extension sets both): buttons of the graph view. */
  openDetails: (() => void) | undefined;
  closeDetails: (() => void) | undefined;
  /** What the graph view has selected last, and the repository it is about; the details tabs show it. */
  private selection: { sel: DetailsSelection | null; repo: Repository | undefined } = { sel: null, repo: undefined };
  /** What the graph views were told last: whether a details tab is open and visible (`detailsTab`). */
  private detailsShown = false;
  /** What the graph views were told last: whether a view of the refs is attached and visible (`refsView`). */
  private refsShown = false;
  /** The roots of the repositories an action of the log is running in (one entry per action), for the question before a repository is closed. */
  private readonly acting: string[] = [];

  /**
   * Made when Bonsai is opened the first time, and kept by the extension until it is deactivated; a closed tab only
   * detaches its surface. No surface is attached yet, so it reads nothing until a view says `ready`.
   */
  constructor(private readonly ctx: vscode.ExtensionContext, private readonly git: API) {
    this.disposables.push(
      git.onDidOpenRepository(() => this.pickRepo()),
      git.onDidCloseRepository(() => this.pickRepo()),
    );
    this.pickRepo();
  }

  /**
   * The tab of Bonsai opens anew. What the user chose stays: the repository from the dropdown, the pages of the log
   * loaded, and the cached log. Only while nothing was chosen the repository is the one of the file open now. The
   * Gravatar setting is read again, as the page reads it for its security policy.
   */
  opened() {
    if (this.followScm && !this.followed) this.startFile = vscode.window.activeTextEditor?.document.uri;
    this.gravatar = vscode.workspace.getConfiguration('bonsai').get<boolean>('gravatar', false);
    this.pickRepo();
  }

  /** A view starts to show the controller: it gets the title and the repositories at once, the rest with its `ready`. */
  attach(surface: Surface) {
    this.surfaces.add(surface);
    surface.setTitle?.(this.title, this.repoName);
    this.post(this.reposMessage(), undefined, [surface]);
    if (surface.kind === 'details') this.detailsVisibility();
    if (surface.kind === 'refs') this.refsVisibility();
  }

  /**
   * A view is gone. The last graph takes along the open question (no other view could answer it), a `reveal` kept for
   * it, and its selection: the details tabs go empty, as a graph opened later tells only what it selects.
   */
  detach(surface: Surface) {
    this.surfaces.delete(surface);
    this.readyGraphs.delete(surface);
    if (surface.kind === 'graph' && ![...this.surfaces].some(s => s.kind === 'graph')) {
      this.heldDialogs = [];
      this.pendingReveal = undefined;
      this.prompts.cancel();
      this.selection = { sel: null, repo: undefined };
      this.postSelection();
    }
    if (surface.kind === 'details') this.detailsVisibility();
    if (surface.kind === 'refs') this.refsVisibility();
  }

  /**
   * A message of view `from`; anything that is not one, or comes from a view no longer attached, is ignored. A list of
   * the refs may send only what REFS_TO_HOST_TYPES names, the details tab only what DETAILS_TO_HOST_TYPES names.
   */
  receive(m: unknown, from: Surface) {
    if (!isToHost(m) || !this.surfaces.has(from)) return;
    if (from.kind === 'refs' && !REFS_TO_HOST_TYPES.includes(m.type)) return;
    if (from.kind === 'details' && !DETAILS_TO_HOST_TYPES.includes(m.type)) return;
    const root = describeAction(m) && this.repo?.rootUri.fsPath;
    if (root) this.acting.push(root);
    const run = origin.run(from, () => messageRepo.run(this.repo, () => this.dispatcher.receive(m)));
    if (root) void run.finally(() => this.acting.splice(this.acting.indexOf(root), 1));
  }

  /** The view is visible again: read soon. What changed while no view was visible has not been read. */
  wake() {
    this.scheduleRefresh();
  }

  /**
   * A details tab was shown, hidden, attached or detached. The graph views hear whether one can be seen (`detailsTab`):
   * then their pane only says so. A tab that shows gets the selection it missed while hidden.
   */
  detailsVisibility() {
    const shown = [...this.surfaces].some(s => s.kind === 'details' && s.visible);
    if (shown !== this.detailsShown) { this.detailsShown = shown; this.post({ type: 'detailsTab', shown }); }
    if (shown) this.postSelection();
  }

  /**
   * A view of the refs was shown, hidden, attached or detached. The graph views hear whether one can be seen
   * (`refsView`): then they hide their own sidebar, which shows the same.
   */
  refsVisibility() {
    const shown = [...this.surfaces].some(s => s.kind === 'refs' && s.visible);
    if (shown !== this.refsShown) { this.refsShown = shown; this.post({ type: 'refsView', shown }); }
  }

  /**
   * The selection to the details tabs that can be seen, or to `to` (one that said `ready`); a hidden one asks for
   * nothing and gets it when it shows. One of another repository than the one shown is none.
   */
  private postSelection(to = [...this.surfaces].filter(s => s.kind === 'details' && s.visible)) {
    const sel = sameRepo(this.selection.repo, this.repo) ? this.selection.sel : null;
    this.post({ type: 'selection', selection: sel }, this.repo, to);
  }

  /** Whether the user sees one of the views that show the data packet; a details tab shows only what it asks for. */
  private visible(): boolean {
    return [...this.surfaces].some(s => s.kind !== 'details' && s.visible);
  }

  // ---------- Repository selection ----------

  /** The repository of the open file or the workspace, else the one selected in Source Control, else the first. */
  private startRepo(repos: Repository[]): Repository | undefined {
    const root = preferredRepo(
      repos.map(r => r.rootUri.fsPath),
      this.startFile?.scheme === 'file' ? this.startFile.fsPath : undefined,
      (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath),
    );
    return repos.find(r => r.rootUri.fsPath === root) ?? repos.find(r => r.ui.selected) ?? repos[0];
  }

  /**
   * Starts with startRepo and chooses again while repositories are still being opened. A change of the selection in the
   * Source Control view is followed as long as the user has not chosen manually. `asked`: a view asked for it (its
   * `ready`, the dropdown), so the state is read even if no view is visible.
   */
  private pickRepo(explicitRoot?: string, asked = false) {
    const repos = this.git.repositories;
    let next: Repository | undefined;
    if (explicitRoot) {
      next = repos.find(r => r.rootUri.fsPath === explicitRoot);
      this.followScm = false;
    } else if ((this.followScm && !this.followed) || !this.repo || !repos.some(r => sameRepo(r, this.repo))) {
      next = this.startRepo(repos);
    } else {
      // The same repository, as the extension hands it out now (the stored object may be an older handle)
      next = repos.find(r => sameRepo(r, this.repo));
    }

    this.repoListeners.forEach(d => d.dispose());
    this.repoListeners = repos.map(r => r.ui.onDidChange(() => {
      if (this.followScm && r.ui.selected && !sameRepo(r, this.repo)) {
        this.followed = true;
        this.setRepo(r);
      }
    }));

    this.setRepo(next, asked);
  }

  private setRepo(repo: Repository | undefined, asked = false) {
    if (repo !== this.repo) {
      this.stateListener?.dispose();
      this.stateListener = repo?.state.onDidChange(() => this.scheduleRefresh());
    }
    // Only another repository starts over: the same one, handed out as a new object, keeps its log and its limit
    if (!sameRepo(repo, this.repo)) {
      this.logCache = undefined;
      this.logLimit = 0;
      this.prompts.cancel(); // a question about the repository shown so far must not be answered in front of this one
    }
    this.repo = repo;
    this.lastSig = undefined;
    this.repoName = repo ? path.basename(repo.rootUri.fsPath) : undefined;
    this.title = this.repoName ? `Bonsai: ${this.repoName}` : 'Bonsai';
    for (const surface of this.surfaces) surface.setTitle?.(this.title, this.repoName);
    this.post(this.reposMessage());
    // A switch nobody asked for (Source Control, a repository opening) is read once a view is visible (`wake`)
    if (asked || this.visible()) this.refresh();
  }

  private reposMessage(): ToWebview {
    return {
      type: 'repos',
      repos: this.git.repositories.map(r => ({ root: r.rootUri.fsPath, name: path.basename(r.rootUri.fsPath) })),
      selected: this.repo?.rootUri.fsPath,
    };
  }

  /**
   * Reads soon after a change nobody asked for (the state of the repository, a view showing again), but only while a
   * view is visible: a hidden one reads when it shows again (`wake`). `lastSig` is the packet that went out last, so
   * that read sends what changed meanwhile.
   */
  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    if (!this.visible()) return;
    // The timer inherits the action that scheduled it; its reading commands are not part of that action
    this.refreshTimer = setTimeout(() => { if (this.visible()) void currentAction.run(undefined, () => this.refresh()); }, 300);
  }

  private service(): GitService | undefined {
    return this.repo && new GitService(this.git.git.path, this.repo, recordCommand);
  }

  /** Marks the running action as done through the Git extension API, whose command line we do not see. */
  private api<T>(call: Promise<T>): Promise<T> {
    // The extension's errors only say "Failed to execute git"; the reason is in what Git printed
    return viaApi(call).catch(e => { throw new Error(apiErrorMessage(e)); });
  }

  // ---------- Data ----------

  private changeItems(repo: Repository, changes: readonly Change[]): ChangeItem[] {
    return changeItems(repo.rootUri.fsPath, changes);
  }

  /** Reads and sends the state now; a call during a running read leads to one more read afterwards. */
  // Reads the repository shown now, not the one of a message, and for every view, not the one that sent it
  private readonly read = coalesced(() => origin.run(undefined, () => messageRepo.run(undefined, () => this.load())));
  private refresh() {
    clearTimeout(this.refreshTimer);
    return this.read();
  }

  /**
   * The lists as VS Code knows them, on the graph of the last read. Refs, stashes and the merge state take several Git
   * processes, and the lists do not depend on them while HEAD stays where it is.
   * @returns whether a packet went out
   */
  private sendKnownLists(repo: Repository): boolean {
    const log = this.logCache;
    const s = repo.state;
    if (!log || log.head !== s.HEAD?.commit) return false;
    const staged = this.changeItems(repo, s.indexChanges);
    const unstaged = this.changeItems(repo, [...s.mergeChanges, ...s.workingTreeChanges, ...s.untrackedChanges]);
    const merge = mergeInfo(this.merge, s.mergeChanges.length, t('incomingSide'));
    const { remotes, providers } = remoteFields(s.remotes);
    const sig = snapshotSignature(log.key, s.HEAD?.name, staged, unstaged, merge, remotes, providers);
    if (sig === this.lastSig) return false;
    this.lastSig = sig;
    this.sendSnapshot(repo, log, staged, unstaged, merge);
    return true;
  }

  private sendSnapshot(repo: Repository, log: LoadedLog, staged: ChangeItem[], unstaged: ChangeItem[], merge: MergeInfo | undefined) {
    const s = repo.state;
    const snapshot = buildSnapshot({
      commits: log.commits, more: log.commits.length >= this.logLimit,
      refs: log.refs, head: log.head, currentBranch: s.HEAD?.name, staged, unstaged, merge, ...remoteFields(s.remotes),
      worktreeSubject: n => t('worktreeRow', n), now: Date.now() / 1000,
    });
    this.postData(this.gravatar ? { ...snapshot, avatars: avatarHashes(snapshot.commits) } : snapshot, repo);
  }

  /** A data packet goes out: the whole one to the graph views, its refs (`refsData`) to the lists of the refs. */
  private postData(snapshot: Snapshot, repo: Repository | undefined) {
    this.post(snapshot, repo);
    this.post(refsData(snapshot), repo);
  }

  private async load() {
    const svc = this.service();
    const repo = this.repo;
    if (!svc || !repo) {
      this.postData({ type: 'data', commits: [], more: false, rows: [], refs: [], maxWidth: 0, staged: [], unstaged: [], changeCount: 0 }, undefined);
      return;
    }
    // Another repository may be chosen while Git answers: what was read of this one is dropped then, and the read that
    // the switch asked for (`coalesced`) follows
    const switched = () => !sameRepo(repo, this.repo);
    try {
      const listsSent = this.sendKnownLists(repo);
      const [refs, head, merge] = await Promise.all([svc.refs(), svc.head(), svc.mergeState()]);
      if (switched()) return;
      this.merge = merge;
      const max = vscode.workspace.getConfiguration('bonsai').get<number>('maxCommits', 1000);
      if (this.logLimit < max) this.logLimit = max; // follows a raised setting; a lowered one applies from the next repository on
      const limit = this.logLimit;
      const key = `${limit}|${head ?? ''}|${JSON.stringify(refs)}`;
      if (this.logCache?.key !== key) {
        const commits = await svc.log(limit);
        if (switched()) return;
        this.logCache = { key, commits, refs, head };
      }

      const s = repo.state;
      const staged = this.changeItems(repo, s.indexChanges);
      const unstaged = this.changeItems(repo, [...s.mergeChanges, ...s.workingTreeChanges, ...s.untrackedChanges]);
      const mInfo = mergeInfo(merge, s.mergeChanges.length, t('incomingSide'));

      const { remotes, providers } = remoteFields(s.remotes);
      const sig = snapshotSignature(key, s.HEAD?.name, staged, unstaged, mInfo, remotes, providers);
      // A packet that went out above makes the view read its diff anyway
      if (sig === this.lastSig) { if (!listsSent) this.post({ type: 'recheck' }); return; }
      this.lastSig = sig;
      this.sendSnapshot(repo, this.logCache, staged, unstaged, mInfo);
    } catch (e) {
      if (switched()) return;
      this.lastSig = undefined; // next refresh should clear the error notice again
      this.post({ type: 'error', message: String((e as Error).message ?? e) }, repo);
    }
  }

  // ---------- Messages from the webview ----------

  /** The way of a message that needs no VS Code (stamp, log, run, refresh) is in dispatch.ts; what is left is here. */
  private readonly dispatcher = new Dispatcher<Repository>({
    shown: () => this.repo && { repo: this.repo, root: this.repo.rootUri.fsPath },
    dropped: title => void vscode.window.showWarningMessage(t('repoSwitched', title)),
    own: m => this.ownMessage(m),
    window: (m, repo) => this.windowMessage(m, repo),
    ctx: repo => ({
      ui: { ...vscodeUi, ...this.prompts.ui, conflicts: async (output, files) => this.post({ type: 'conflicts', files, output }) },
      svc: this.service()!, repo,
      api: call => this.api(call), progress: (title, fn) => this.withProgress(title, fn), post: msg => this.post(msg),
      memory: { get: key => this.ctx.globalState.get(key), set: (key, value) => Promise.resolve(this.ctx.globalState.update(key, value)) },
    }),
    post: m => this.post(m),
    failed: message => void vscode.window.showErrorMessage(`Bonsai: ${message}`),
    refresh: () => void this.refresh(),
  }, activity);

  /** What is about the views and the state of the controller, not about the repository: no refresh follows. */
  private async ownMessage(m: ToHost): Promise<boolean> {
    switch (m.type) {
      case 'ready': {
        // A page that loads anew: whatever it was asked is gone. Questions show in the graph only, so a list that loads
        // anew leaves them, and so does the first page of a graph, which was never asked anything; it gets what was
        // held for it (`heldDialogs`).
        const from = origin.getStore();
        const held = from?.kind === 'graph' ? this.heldDialogs.splice(0) : [];
        if (from?.kind === 'graph') { if (this.readyGraphs.has(from)) this.prompts.cancel(); this.readyGraphs.add(from); }
        const look: ToWebview = { type: 'look', look: this.ctx.globalState.get(LOOK_KEY) === undefined ? undefined : sanitizeLook(this.ctx.globalState.get(LOOK_KEY)) };
        // The details tab reads nothing of the repository: it gets the repositories, the look and the selection
        if (from?.kind === 'details') { this.post(this.reposMessage(), undefined, [from]); this.post(look, undefined, [from]); this.postSelection([from]); return true; }
        if (from?.kind === 'graph') {
          this.post(look, undefined, [from]);
          this.post({ type: 'detailsTab', shown: this.detailsShown }, undefined, [from]);
          this.post({ type: 'refsView', shown: this.refsShown }, undefined, [from]);
        }
        this.pickRepo(undefined, true);
        // After `repos`, before the data packet: the page keeps it until that has come
        const pending = from?.kind === 'graph' ? this.pendingReveal : undefined;
        if (pending) { this.pendingReveal = undefined; this.post(pending.msg, pending.repo); }
        // A question answered or given up meanwhile is not shown
        for (const d of held) if (d.msg.type !== 'ask' || (this.prompts.open && d.msg.id === this.prompts.lastId)) this.post(d.msg, d.repo);
        return true;
      }
      case 'reveal': { const target = sanitizeRevealTarget(m.target); if (target) this.reveal(target); return true; }
      case 'selection':
        this.selection = { sel: sanitizeSelection(m.selection), repo: messageRepo.getStore() };
        this.postSelection();
        return true;
      case 'openDetails': this.openDetails?.(); return true;
      case 'closeDetails': this.closeDetails?.(); return true;
      case 'answer': this.prompts.answer(m.id, m.value); return true;
      case 'saveLook': {
        const look = sanitizeLook(m.look);
        await this.ctx.globalState.update(LOOK_KEY, look);
        // The details tabs follow the look of the graph view at once; the graph view takes theirs with its next `ready`
        // (a look that changes under it would drop the diff it is waiting for)
        const from = origin.getStore();
        if (from?.kind === 'graph') this.post({ type: 'look', look }, undefined, [...this.surfaces].filter(s => s.kind === 'details'));
        return true;
      }
      case 'activity': this.post({ type: 'activity', entries: activity.entries }); return true;
      case 'refresh': this.logCache = undefined; this.lastSig = undefined; await this.repo?.status(); this.refresh(); return true;
      case 'selectRepo': this.pickRepo(m.root, true); return true;
      case 'addRepo': await this.addRepo(); return true;
      case 'closeRepo': await this.closeRepo(m.root); return true;
      case 'loadMore':
        this.logLimit += vscode.workspace.getConfiguration('bonsai').get<number>('maxCommits', 1000);
        this.refresh();
        return true;
      case 'copy': await vscode.env.clipboard.writeText(m.text); return true;
    }
    return false;
  }

  /**
   * Asks for a folder and opens the repository in it, or in the nearest folder above it that is one (the Git extension
   * decides), then shows it. A folder that is in none says so and changes nothing.
   */
  private async addRepo() {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      title: t('addRepoTitle'), openLabel: t('addRepoOpen'),
      defaultUri: this.repo && vscode.Uri.joinPath(this.repo.rootUri, '..'),
    });
    const folder = picked?.[0];
    if (!folder) return;
    let opened: Repository | null;
    try {
      opened = await this.git.openRepository(folder);
    } catch (e) {
      void vscode.window.showErrorMessage(`Bonsai: ${t('addRepoFailed', String((e as Error).message ?? e))}`);
      return;
    }
    // Only a repository the Git extension lists can be shown; pickRepo of a root it does not know would show none
    const listed = opened && this.git.repositories.find(r => sameRepo(r, opened!));
    if (!listed) { void vscode.window.showWarningMessage(t('notARepo', folder.fsPath)); return; }
    this.pickRepo(listed.rootUri.fsPath, true);
  }

  /**
   * Closes a repository as Source Control does ("Close Repository"): it leaves Bonsai and Source Control, while the
   * folder stays in the workspace and on disk. The Git API has no way to close one, so the command of the Git extension
   * does it, given the root of the repository (it takes a repository, a Source Control handle or a Uri). With changes,
   * a running action or an open question in it, the user is asked first.
   */
  private async closeRepo(root: string) {
    const find = () => this.git.repositories.find(r => sameRoot(r.rootUri.fsPath, root));
    const repo = find();
    if (!repo) return;
    const s = repo.state;
    const open = s.indexChanges.length + s.workingTreeChanges.length + s.mergeChanges.length + s.untrackedChanges.length > 0
      || !!s.rebaseCommit || this.acting.some(r => sameRoot(r, root)) || (this.prompts.open && sameRepo(repo, this.repo));
    if (open && !await vscodeUi.confirm(t('closeRepoAsk', path.basename(root)), t('closeRepoAction'), t('closeRepoDetail'))) return;
    const now = find(); // it may have gone while the question was open
    if (!now) return;
    await vscode.commands.executeCommand('git.close', now.rootUri);
    // The Git extension tells of it (onDidCloseRepository), too; this is for the repository shown and does not wait for that
    this.pickRepo(undefined, true);
  }

  /** What needs the window: editors, the clipboard, the rebase dialog. */
  private async windowMessage(m: ToHost, repo: Repository): Promise<'done' | 'refresh' | undefined> {
    switch (m.type) {
      case 'openDiff': {
        // The git: provider throws "file not found" for paths that do not exist in the ref: commitDiffRefs uses the empty tree there
        const { left: leftRef, right: rightRef } = commitDiffRefs(m);
        const left = this.git.toGitUri(vscode.Uri.joinPath(repo.rootUri, m.oldPath ?? m.path), leftRef);
        const right = this.git.toGitUri(vscode.Uri.joinPath(repo.rootUri, m.path), rightRef);
        await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(m.path)} (${m.hash.slice(0, 7)})`, { preview: true });
        return 'done';
      }
      case 'openChange': await this.openChange(repo, m.path, m.staged); return 'done';
      case 'openUrl': if (/^https?:\/\//i.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url, true)); return 'done';
      case 'openFile': await this.openFile(repo, m.path, m.line, m.staged); return 'done';
      case 'loadDiff': await this.loadDiff(repo, m.path, m.staged, m.context); return 'done';
      case 'mergeEditor': await vscode.commands.executeCommand('git.openMergeEditor', vscode.Uri.joinPath(repo.rootUri, m.path)); return 'done';
      // Opening the dialog changes nothing; starting the rebase from it is what lands in the activity log
      case 'interactiveRebase': await openInteractiveRebase(this.ctx.extensionUri, this.service()!, repo, await this.service()!.rebaseRange(m.hash),
        run => this.dispatcher.logged({ title: 'Interactive rebase', subtitle: m.hash.slice(0, 7) }, run, repo.rootUri.fsPath)); return 'refresh';
      case 'interactiveRebaseOnto': await openInteractiveRebase(this.ctx.extensionUri, this.service()!, repo, await this.service()!.rebaseRangeOnto(m.ref),
        run => this.dispatcher.logged({ title: 'Interactive rebase', subtitle: m.ref }, run, repo.rootUri.fsPath)); return 'refresh';
      case 'compareLocal': await this.compareLocal(repo, m.hash); return 'done';
      case 'copyCommitInfo': await vscode.env.clipboard.writeText(await this.service()!.commitInfo(m.hash)); return 'done';
      default: return undefined;
    }
  }

  /**
   * Shows a ref or a view in the graph view, for a list of the refs. With no graph ready yet it is kept, the last one
   * only, until one says `ready`. With no graph visible the extension opens one or brings it to the front
   * (`openGraph`), leaving the focus in the list.
   */
  private reveal(target: RevealTarget) {
    const msg: ToWebview = { type: 'reveal', target };
    if (!this.graphVisible()) this.openGraph?.(true);
    if (this.readyGraphs.size) { this.pendingReveal = undefined; this.post(msg); return; }
    this.pendingReveal = { msg, repo: messageRepo.getStore() };
  }

  private graphVisible(): boolean {
    return [...this.surfaces].some(s => s.kind === 'graph' && s.visible);
  }

  /**
   * A question or dialog of an action a list of the refs started: only the graph view shows it, so a graph that is not
   * visible is brought to the front, or opened (`openGraph`). While no graph has said `ready` (none was attached, or
   * its page is still loading) it is held for the first `ready`, and so is what follows while something is held; once
   * a graph is ready it goes to the graphs at once.
   * @returns whether it is held for that
   */
  private holdForGraph(msg: ToWebview, repo: Repository | undefined): boolean {
    const graphs = () => [...this.surfaces].some(s => s.kind === 'graph');
    const waiting = this.readyGraphs.size === 0 || this.heldDialogs.length > 0;
    if (!this.graphVisible()) this.openGraph?.(false);
    if (!waiting || !graphs()) return false;
    this.heldDialogs.push({ msg, repo });
    return true;
  }

  /**
   * Opens a file of the working copy, at line `line` (from 1) when it is a whole number. A line of the staged diff
   * counts in the index: with `staged` it is looked up in the working copy first. Anything else as `line` is ignored.
   */
  private async openFile(repo: Repository, rel: string, line?: unknown, staged?: unknown) {
    const uri = vscode.Uri.joinPath(repo.rootUri, rel);
    if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
      await vscode.commands.executeCommand('vscode.open', uri);
      return;
    }
    const at = staged === true ? await this.service()!.worktreeLine(rel, line) : line;
    await vscode.commands.executeCommand('vscode.open', uri, { selection: new vscode.Range(at - 1, 0, at - 1, 0) });
  }

  /** Diff for the embedded view (right of the lists). */
  private async loadDiff(repo: Repository, rel: string, staged: boolean, context?: number) {
    this.post(await readLocalDiff(this.service()!, repo, rel, staged, context, this.merge?.hash));
  }

  /** A commit against the working tree, all files in one multi-file diff. */
  private async compareLocal(repo: Repository, hash: string) {
    const short = hash.slice(0, 7);
    const files = await this.service()!.changedSince(hash);
    if (!files.length) { void vscode.window.showInformationMessage(t('compareNone', short)); return; }
    const resources = files.map(f => {
      const uri = vscode.Uri.joinPath(repo.rootUri, f.path);
      const { left, right } = compareRefs(hash, f.status);
      return [uri, this.git.toGitUri(uri, left), right === undefined ? uri : this.git.toGitUri(uri, right)];
    });
    await vscode.commands.executeCommand('vscode.changes', t('compareTitle', short), resources);
  }

  private async openChange(repo: Repository, rel: string, staged: boolean) {
    const c = findChange(repo, rel, staged);
    if (!c) return;
    const name = path.basename(c.uri.fsPath);
    const view = changeView(c.status, staged);
    if ('open' in view) { await vscode.commands.executeCommand('vscode.open', c.uri); return; } // conflicts: VS Code offers the merge editor there
    const side = (x: DiffSide) => {
      const uri = x.file === 'original' ? c.originalUri : c.uri;
      return x.ref === undefined ? uri : this.git.toGitUri(uri, x.ref);
    };
    await vscode.commands.executeCommand('vscode.diff', side(view.left), side(view.right), t(view.title, name), { preview: true });
  }

  private withProgress<T>(title: string, fn: () => Promise<T>): Promise<T> {
    return Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, fn));
  }

  /**
   * Sends to the views, by default to those `targets` names for the message and the view that sent the one being
   * handled. Answers carry the repository they are about (`root`, see `RepoStamp`): by default the one that was shown
   * when the message being handled arrived, else the one shown now.
   */
  private post(msg: ToWebview, repo = messageRepo.getStore() ?? this.repo, to = targets(msg, this.surfaces, origin.getStore())) {
    if (msg.type === 'repos' || msg.type === 'activity' || msg.type === 'look' || msg.type === 'detailsTab' || msg.type === 'refsView') { for (const surface of to) surface.post(msg); return; }
    // A list of the refs started the action: the graph view is brought up for its question or dialog
    if (DIALOGS.includes(msg.type) && origin.getStore()?.kind === 'refs' && this.holdForGraph(msg, repo)) return;
    // The view drops a question about another repository, and the flow would wait for its answer: cancelled instead.
    // So is a question that no view can show.
    if (msg.type === 'ask' && ((repo && !sameRepo(repo, this.repo)) || !to.length)) { this.prompts.cancel(); return; }
    for (const surface of to) surface.post({ ...msg, root: repo?.rootUri.fsPath });
  }

  /** The extension is deactivated: no view hears from it again, and nothing it listens to makes it read. */
  dispose() {
    this.surfaces.clear();
    this.readyGraphs.clear();
    this.pendingReveal = undefined;
    this.heldDialogs = [];
    this.selection = { sel: null, repo: undefined };
    this.prompts.cancel();
    clearTimeout(this.refreshTimer);
    this.stateListener?.dispose();
    this.repoListeners.forEach(d => d.dispose());
    this.disposables.forEach(d => d.dispose());
  }
}
