import * as vscode from 'vscode';
import * as path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import { Status, type API, type Change, type Repository } from './git';
import { GitService, type CommitInfo, type MergeState, type RefInfo } from './gitService';
import { parseDiff } from './diff';
import { preferredRepo, repoRelative, sameRepo, sameRoot } from './paths';
import { isConflict, type ChangeItem } from './changes';
import { changeItems, readLocalDiff, remoteFields } from './readSnapshot';
import { avatarHashes } from './avatars';
import { buildSnapshot, mergeInfo, snapshotSignature, type MergeInfo } from './snapshot';
import { coalesced } from './coalesced';
import { diffPayload, isToHost, sanitizeLook, type ToHost, type ToWebview } from './protocol';
import { READ_ONLY_TYPES, UNBOUND_TYPES, handleRepoMessage, type MessageCtx } from './messages';
import { changeView, commitDiffRefs, compareRefs, type DiffSide } from './diffTargets';
import { apiErrorMessage } from './operations';
import { pageHtml } from './pageHtml';
import { Prompts } from './prompts';
import { findChange } from './flows';
import { vscodeUi } from './ui';
import { t } from './i18n';
import { openInteractiveRebase } from './rebasePanel';
import { ActivityLog, ActivityRecorder, describeAction, formatCommand, isWriteCommand } from './activityLog';

/** Where the host keeps the look of the diff toolbar (globalState). */
const LOOK_KEY = 'bonsai.diffLook';

/** The activity log entry the running action belongs to; Git commands and API calls find it here without being passed it. */
const currentAction = new AsyncLocalStorage<ActivityRecorder | undefined>();

/** The repository that was shown when the message being handled arrived; its answers and questions are about that one. */
const messageRepo = new AsyncLocalStorage<Repository | undefined>();

/** Refs and HEAD are part of the key, so they stay as true as the commits. */
interface LoadedLog {
  key: string;
  commits: CommitInfo[];
  refs: RefInfo[];
  head: string | undefined;
}

export class BonsaiPanel implements vscode.Disposable {
  static current: BonsaiPanel | undefined;
  /** Kept when the panel is closed and reopened; gone when the window reloads. */
  private static readonly activity = new ActivityLog();

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private repoListeners: vscode.Disposable[] = [];
  private stateListener: vscode.Disposable | undefined;
  private repo: Repository | undefined;
  private followScm = true;
  /** The open question of an action, asked in the view. */
  private readonly prompts = new Prompts(m => this.post(m));
  /** The file that was open when Bonsai was opened; it says which repository to start with. */
  private readonly startFile = vscode.window.activeTextEditor?.document.uri;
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
  /** Opt-in to Gravatar, read when the panel opens: the page security policy has to allow the images. */
  private readonly gravatar = vscode.workspace.getConfiguration('bonsai').get<boolean>('gravatar', false);

  static show(ctx: vscode.ExtensionContext, git: API) {
    if (BonsaiPanel.current) {
      BonsaiPanel.current.panel.reveal();
      return;
    }
    BonsaiPanel.current = new BonsaiPanel(ctx, git);
  }

  private constructor(private readonly ctx: vscode.ExtensionContext, private readonly git: API) {
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('bonsai', 'Bonsai', vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    this.panel.webview.html = this.html(media);

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.onDidChangeViewState(e => { if (e.webviewPanel.visible) this.scheduleRefresh(); }),
      this.panel.webview.onDidReceiveMessage((m: unknown) => { if (isToHost(m)) void messageRepo.run(this.repo, () => this.onMessage(m)); }),
      git.onDidOpenRepository(() => this.pickRepo()),
      git.onDidCloseRepository(() => this.pickRepo()),
    );
    this.pickRepo();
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
   * Source Control view is followed as long as the user has not chosen manually.
   */
  private pickRepo(explicitRoot?: string) {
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

    this.setRepo(next);
  }

  private setRepo(repo: Repository | undefined) {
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
    this.panel.title = repo ? `Bonsai: ${path.basename(repo.rootUri.fsPath)}` : 'Bonsai';
    this.post({
      type: 'repos',
      repos: this.git.repositories.map(r => ({ root: r.rootUri.fsPath, name: path.basename(r.rootUri.fsPath) })),
      selected: repo?.rootUri.fsPath,
    });
    this.refresh();
  }

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    // The timer inherits the action that scheduled it; its reading commands are not part of that action
    this.refreshTimer = setTimeout(() => currentAction.run(undefined, () => this.refresh()), 300);
  }

  private service(): GitService | undefined {
    return this.repo && new GitService(this.git.git.path, this.repo, (args, stdout, stderr, ok) => {
      if (!isWriteCommand(args)) return;
      currentAction.getStore()?.commands.push({ command: formatCommand(args), output: [stdout, stderr].filter(s => s.trim()).join('\n'), ok });
    });
  }

  /** Marks the running action as done through the Git extension API, whose command line we do not see. */
  private api<T>(call: Promise<T>): Promise<T> {
    const rec = currentAction.getStore();
    if (rec) rec.api = true;
    // The extension's errors only say "Failed to execute git"; the reason is in what Git printed
    return call.catch(e => { throw new Error(apiErrorMessage(e)); });
  }

  /** Runs `fn` and adds what it did to the activity log. Errors are logged and thrown on. */
  private async logged<T>(desc: { title: string; subtitle?: string }, fn: () => Promise<T>, repo = this.repo): Promise<T> {
    const rec = new ActivityRecorder();
    // The repository the action started in: another one may be shown by the time it ends
    const name = repo ? path.basename(repo.rootUri.fsPath) : '';
    try {
      return await currentAction.run(rec, fn);
    } catch (e) {
      rec.error ??= String((e as Error).message ?? e);
      throw e;
    } finally {
      const entry = BonsaiPanel.activity.record(desc, name, rec);
      if (entry) this.post({ type: 'activity', entries: BonsaiPanel.activity.entries });
    }
  }

  // ---------- Data ----------

  private rel(uri: vscode.Uri): string {
    return repoRelative(this.repo!.rootUri.fsPath, uri.fsPath);
  }

  private changeItems(repo: Repository, changes: readonly Change[]): ChangeItem[] {
    return changeItems(repo.rootUri.fsPath, changes);
  }

  /** Reads and sends the state now; a call during a running read leads to one more read afterwards. */
  private readonly read = coalesced(() => messageRepo.run(undefined, () => this.load())); // reads the repository shown now, not the one of a message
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
    this.post(this.gravatar ? { ...snapshot, avatars: avatarHashes(snapshot.commits) } : snapshot, repo);
  }

  private async load() {
    const svc = this.service();
    const repo = this.repo;
    if (!svc || !repo) {
      this.post({ type: 'data', commits: [], more: false, rows: [], refs: [], maxWidth: 0, staged: [], unstaged: [], changeCount: 0 }, undefined);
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

  private async onMessage(m: ToHost): Promise<void> {
    const described = describeAction(m);
    // Sent for the repository the view showed before a switch, before the view had heard of it
    if (m.root !== undefined && !UNBOUND_TYPES.includes(m.type) && !sameRoot(m.root, this.repo?.rootUri.fsPath)) {
      if (described) void vscode.window.showWarningMessage(t('repoSwitched', described.title));
      return;
    }
    // Runs again inside logged(); the recorder is then set and the message is handled for real
    if (described && !currentAction.getStore()) return this.logged(described, () => this.onMessage(m)).catch(() => undefined);
    const repo = this.repo;
    try {
      switch (m.type) {
        case 'ready':
          this.prompts.cancel(); // the page is new: whatever it was asked is gone
          this.post({ type: 'look', look: this.ctx.globalState.get(LOOK_KEY) === undefined ? undefined : sanitizeLook(this.ctx.globalState.get(LOOK_KEY)) });
          this.pickRepo();
          return;
        case 'answer': this.prompts.answer(m.id, m.value); return;
        case 'saveLook': await this.ctx.globalState.update(LOOK_KEY, sanitizeLook(m.look)); return;
        case 'activity': this.post({ type: 'activity', entries: BonsaiPanel.activity.entries }); return;
        case 'refresh': this.logCache = undefined; this.lastSig = undefined; await this.repo?.status(); this.refresh(); return;
        case 'selectRepo': this.pickRepo(m.root); return;
        case 'loadMore':
          this.logLimit += vscode.workspace.getConfiguration('bonsai').get<number>('maxCommits', 1000);
          this.refresh();
          return;
        case 'copy': await vscode.env.clipboard.writeText(m.text); return;
      }
      if (!repo) return;

      switch (m.type) {
        case 'openDiff': {
          // The git: provider throws "file not found" for paths that do not exist in the ref: commitDiffRefs uses the empty tree there
          const { left: leftRef, right: rightRef } = commitDiffRefs(m);
          const left = this.git.toGitUri(vscode.Uri.joinPath(repo.rootUri, m.oldPath ?? m.path), leftRef);
          const right = this.git.toGitUri(vscode.Uri.joinPath(repo.rootUri, m.path), rightRef);
          await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(m.path)} (${m.hash.slice(0, 7)})`, { preview: true });
          return;
        }
        case 'openChange': await this.openChange(repo, m.path, m.staged); return;
        case 'openUrl': if (/^https?:\/\//i.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url, true)); return;
        case 'openFile': await vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(repo.rootUri, m.path)); return;
        case 'loadDiff': await this.loadDiff(repo, m.path, m.staged, m.context); return;
        case 'mergeEditor': await vscode.commands.executeCommand('git.openMergeEditor', vscode.Uri.joinPath(repo.rootUri, m.path)); return;
        // Opening the dialog changes nothing; starting the rebase from it is what lands in the activity log
        case 'interactiveRebase': await openInteractiveRebase(this.ctx.extensionUri, this.service()!, repo, await this.service()!.rebaseRange(m.hash),
          run => this.logged({ title: 'Interactive rebase', subtitle: m.hash.slice(0, 7) }, run, repo)); break;
        case 'interactiveRebaseOnto': await openInteractiveRebase(this.ctx.extensionUri, this.service()!, repo, await this.service()!.rebaseRangeOnto(m.ref),
          run => this.logged({ title: 'Interactive rebase', subtitle: m.ref }, run, repo)); break;
        case 'compareLocal': await this.compareLocal(repo, m.hash); return;
        case 'copyCommitInfo': await vscode.env.clipboard.writeText(await this.service()!.commitInfo(m.hash)); return;
        // Every other type acts on the repository: messages.ts. The type checker leaves exactly those here.
        default: {
          const c: MessageCtx = {
            ui: { ...vscodeUi, ...this.prompts.ui, conflicts: async (output, files) => this.post({ type: 'conflicts', files, output }) },
            svc: this.service()!, repo,
            api: call => this.api(call), progress: (title, fn) => this.withProgress(title, fn), post: msg => this.post(msg),
            memory: { get: key => this.ctx.globalState.get(key), set: (key, value) => Promise.resolve(this.ctx.globalState.update(key, value)) },
          };
          await handleRepoMessage(m, c);
          if (READ_ONLY_TYPES.includes(m.type)) return;
        }
      }
    } catch (e) {
      const rec = currentAction.getStore();
      if (rec) rec.error = String((e as Error).message ?? e);
      vscode.window.showErrorMessage(`Bonsai: ${(e as Error).message ?? e}`);
      // The view waits for the answer of a question that only reads (details, the inputs of the merge dialog …): it is told
      if ((READ_ONLY_TYPES as readonly string[]).includes(m.type)) this.post({ type: 'error', message: String((e as Error).message ?? e) });
    }
    // No waiting: what the action changed is known by now. The reading commands are not part of the action.
    void currentAction.run(undefined, () => this.refresh());
  }

  /** Diff for the embedded view (right of the lists). */
  private async loadDiff(repo: Repository, rel: string, staged: boolean, context?: number) {
    this.post(await readLocalDiff(this.service()!, repo, rel, staged, context, this.merge?.hash));
  }

  /** Diff for a local change: unstaged = index ↔ working copy, staged = HEAD ↔ index. */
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
   * Sends to the view. Answers carry the repository they are about (`root`, see `RepoStamp`): by default the one that was
   * shown when the message being handled arrived, else the one shown now.
   */
  private post(msg: ToWebview, repo = messageRepo.getStore() ?? this.repo) {
    if (msg.type === 'repos' || msg.type === 'activity' || msg.type === 'look') { this.panel.webview.postMessage(msg); return; }
    // The view drops a question about another repository, and the flow would wait for its answer: cancelled instead
    if (msg.type === 'ask' && repo && !sameRepo(repo, this.repo)) { this.prompts.cancel(); return; }
    this.panel.webview.postMessage({ ...msg, root: repo?.rootUri.fsPath });
  }

  // ---------- HTML ----------

  private html(media: vscode.Uri): string {
    const w = this.panel.webview;
    return pageHtml({
      nonce: Math.random().toString(36).slice(2) + Date.now().toString(36),
      cspSource: w.cspSource,
      css: String(w.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'))),
      uri: file => String(w.asWebviewUri(vscode.Uri.joinPath(media, file))),
      gravatar: this.gravatar,
    });
  }

  dispose() {
    this.prompts.cancel();
    BonsaiPanel.current = undefined;
    clearTimeout(this.refreshTimer);
    this.stateListener?.dispose();
    this.repoListeners.forEach(d => d.dispose());
    this.disposables.forEach(d => d.dispose());
  }
}
