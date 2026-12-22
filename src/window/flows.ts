import * as path from 'path';
import { ForcePushMode, Status, type Change, type Repository } from '../git/git';
import type { GitService, Outcome } from '../git/gitService';
import { sanitizePullChoice, type CheckoutMode, type PullInfo, type PullSource } from './protocol';
import { MERGE_OPTIONS, RESET_MODES, createdRemoteBranch, isAuthFailure, remoteMessages, unsupportedWithConflicts, type MergeOption, type PushOptions, type ResetMode } from '../git/operations';
import { checkHunk, hunkBody, hunkPatch, linesPatch, parseDiff, type Hunk, type ParsedDiff } from '../git/diff';
import { mergeInfo } from '../data/snapshot';
import { repoRelative } from '../shared/paths';
import { stashLabel } from '../git/changes';
import { currentAction } from './activityLog';
import { t } from '../shared/i18n';
import type { Strings } from '../shared/i18n';
import type { CheckoutUi, PullUi, Ui } from './ui';

/**
 * What the user does to a repository, from the first question to the result: dry run, dialog, Git, follow-up. The
 * flows know nothing of VS Code; they reach the user through `Ui`, the repository through `Repository` and Git
 * through `GitService`, so tests run them against a real temporary repository with scripted answers.
 */
export interface FlowCtx {
  ui: Ui & CheckoutUi & PullUi;
  svc: GitService;
  repo: Repository;
  /** Wraps a call into the Git extension API, whose command line we do not see (the activity log notes it). */
  api<T>(call: Promise<T>): Promise<T>;
  /** Runs `fn` while a progress notification is shown. */
  progress<T>(title: string, fn: () => Promise<T>): Promise<T>;
  /** What the user chose last time, kept across sessions. */
  memory: Memory;
}

export interface Memory {
  get(key: string): unknown;
  set(key: string, value: unknown): Promise<void>;
}

/** Where it is kept that "Stash and reapply" was chosen for the last checkout. */
export const CHECKOUT_STASH_KEY = 'bonsai.checkoutStash';

/** Where the last choice in the pull dialog is kept. */
export const PULL_CHOICE_KEY = 'bonsai.pullChoice';

/**
 * After an operation: refresh the status and, as Fork does, show what Git printed if it stopped on conflicts.
 * The banner in the panel takes over from there, so the dialog only informs.
 */
export async function finish(ui: Ui, repo: Repository, outcome?: Outcome): Promise<void> {
  await repo.status();
  // The action is not done: the activity log says so instead of "succeeded"
  const running = currentAction.getStore();
  if (running && (outcome?.conflicted || outcome?.stopped)) running.open = true;
  if (outcome?.conflicted) {
    await ui.conflicts(outcome.output, repo.state.mergeChanges.map(c => repoRelative(repo.rootUri.fsPath, c.uri.fsPath)));
  } else if (outcome?.stopped) {
    ui.error(`${t('rebaseStopped')}\n${outcome.stopped}`);
  }
}

/** Branch names stay as they are; full commit hashes are shortened for display. */
const shown = (ref: string) => (/^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref);

const placeholder = (conflicts: string[], extra = '') =>
  conflicts.length ? `${t('previewConflicts', conflicts.join(', '))}${extra}` : t('previewClean');

/** Changes that a hard reset or a rebase would touch: everything except untracked files. */
const trackedChanges = (repo: Repository): Change[] => {
  const s = repo.state;
  return [...s.indexChanges, ...s.workingTreeChanges, ...s.mergeChanges].filter(c => c.status !== Status.UNTRACKED);
};

const MERGE_TEXT: Record<MergeOption, [keyof Strings, keyof Strings, string]> = {
  default: ['mergeOptDefault', 'mergeOptDefaultDesc', ''],
  noFf: ['mergeOptNoFf', 'mergeOptNoFfDesc', '--no-ff'],
  squash: ['mergeOptSquash', 'mergeOptSquashDesc', '--squash'],
  noCommit: ['mergeOptNoCommit', 'mergeOptNoCommitDesc', '--no-commit'],
};

/**
 * Merge `ref` into the current branch. Shows a dry run first (conflicts named in the placeholder) and the
 * same options as Fork. Squash is withheld when conflicts are expected, see unsupportedWithConflicts().
 */
export async function runMerge(c: FlowCtx, ref: string): Promise<void> {
  const conflicts = await c.svc.preview('merge', ref);
  const offered = MERGE_OPTIONS.filter(o => !unsupportedWithConflicts({ kind: 'merge', option: o }, conflicts));
  const pick = await c.ui.pick(
    offered.map(option => ({
      option,
      label: t(MERGE_TEXT[option][0]),
      description: t(MERGE_TEXT[option][1]),
      detail: MERGE_TEXT[option][2] || undefined,
    })),
    {
      title: t('mergeTitle', shown(ref), c.repo.state.HEAD?.name ?? 'HEAD'),
      action: t('mergeBtn'),
      placeHolder: placeholder(conflicts, offered.length < MERGE_OPTIONS.length ? ` (${t('squashOff')})` : ''),
    },
  );
  if (!pick) return;
  await finish(c.ui, c.repo, await c.svc.merge(ref, pick.option));
}

/**
 * Cherry-pick `hash` onto the current branch. Expected conflicts are only named in the placeholder: the operation
 * still starts and Bonsai shows it like a merge. Without committing there is nothing to show or abort, so that
 * combination is refused, see unsupportedWithConflicts().
 */
export async function runCherryPick(c: FlowCtx, hash: string): Promise<void> {
  const conflicts = await c.svc.preview('cherryPick', hash);
  const items = [
    { id: 'commit', label: t('optCommit'), picked: true },
    { id: 'origin', label: t('optAppendOrigin'), detail: '-x', picked: false },
  ];
  const picks = await c.ui.pickMany(items, { title: t('cherryTitle', shown(hash)), placeHolder: placeholder(conflicts), action: 'Cherry-pick' });
  if (!picks) return;
  const commit = picks.some(p => p.id === 'commit');
  if (unsupportedWithConflicts({ kind: 'cherryPick', commit }, conflicts)) {
    c.ui.error(t('errNoCommitConflicts', conflicts.join(', ')));
    return;
  }
  await finish(c.ui, c.repo, await c.svc.cherryPick(hash, { commit, appendOrigin: picks.some(p => p.id === 'origin') }));
}

/** Revert `hash`. Expected conflicts are named in the dialog; the operation still starts, see runCherryPick(). */
export async function runRevert(c: FlowCtx, hash: string): Promise<void> {
  const conflicts = await c.svc.preview('revert', hash);
  const subject = (await c.svc.run(['log', '-1', '--format=%s', hash])).trim();
  const choice = await c.ui.choose(
    t('confirmRevert', subject),
    [t('revertBtn'), t('revertNoCommit')],
    conflicts.length ? t('previewConflicts', conflicts.join(', ')) : undefined,
  );
  if (!choice) return;
  await finish(c.ui, c.repo, await c.svc.revert(hash, { commit: choice === t('revertBtn') }));
}

const RESET_TEXT: Record<ResetMode, [keyof Strings, keyof Strings]> = {
  mixed: ['resetMixed', 'resetMixedDesc'],
  soft: ['resetSoft', 'resetSoftDesc'],
  hard: ['resetHard', 'resetHardDesc'],
};

/**
 * Move the current branch to `hash`. Hard is the only mode that destroys work, and only tracked changes
 * (untracked files stay), so the confirmation appears only when there are some.
 */
export async function runReset(c: FlowCtx, hash: string): Promise<void> {
  const pick = await c.ui.pick(
    RESET_MODES.map(mode => ({
      mode, label: t(RESET_TEXT[mode][0]), description: t(RESET_TEXT[mode][1]), detail: `--${mode}`,
    })),
    { title: t('resetTitle', c.repo.state.HEAD?.name ?? 'HEAD', shown(hash)), action: 'Reset' },
  );
  if (!pick) return;
  if (pick.mode === 'hard') {
    const lost = new Set(trackedChanges(c.repo).map(ch => ch.uri.fsPath)).size;
    if (lost && !(await c.ui.confirm(t('confirmResetHard', lost), t('resetHardBtn')))) return;
  }
  await c.svc.reset(hash, pick.mode);
  await c.repo.status();
}

/**
 * Rebase the current branch onto `ref`. There is no dry run: a rebase replays several commits, each of which can
 * conflict. Conflicts are handled by the banner (Resolve, Continue, Skip, Abort). Git refuses a dirty tree unless
 * the local changes are stashed, so that option is pre-ticked when there are tracked changes.
 */
export async function runRebase(c: FlowCtx, ref: string): Promise<void> {
  const picks = await c.ui.pickMany(
    [{ id: 'autostash', label: t('optAutostash'), detail: '--autostash', picked: trackedChanges(c.repo).length > 0 }],
    { title: t('rebaseTitle', c.repo.state.HEAD?.name ?? 'HEAD', shown(ref)), action: 'Rebase' },
  );
  if (!picks) return;
  await finish(c.ui, c.repo, await c.svc.rebase(ref, { autostash: picks.length > 0 }));
}

/**
 * Continues a stopped rebase; refused while conflicts are open. Where Git refused a new message, Continue would go on
 * without it, so it asks first unless the commit has been amended to another message.
 */
export async function runRebaseContinue(c: FlowCtx): Promise<void> {
  if (c.repo.state.mergeChanges.length) throw new Error(t('errConflicts'));
  if ((await c.svc.mergeState())?.rebase?.refused && await c.svc.refusedMessagePending()
    && !(await c.ui.confirm(t('confirmContinueRefused'), t('rebaseContinue')))) return;
  await finish(c.ui, c.repo, await c.svc.rebaseContinue());
}

/** Drops the commit the rebase is stuck on, after asking. */
export async function runRebaseSkip(c: FlowCtx): Promise<void> {
  if (await c.ui.confirm(t('confirmRebaseSkip'), t('rebaseSkip'))) await finish(c.ui, c.repo, await c.svc.rebaseSkip());
}

const ABORT_TEXT = { merge: 'confirmAbortMerge', cherryPick: 'confirmAbortCherryPick', revert: 'confirmAbortRevert', rebase: 'confirmAbortRebase' } as const;
/** The button that aborts says what it aborts: in German both it and the way out would otherwise read "Abbrechen". */
const ABORT_BUTTON = { merge: 'abortMerge', cherryPick: 'abortCherryPick', revert: 'abortRevert', rebase: 'abortRebase' } as const;

/**
 * Aborts whichever of merge, cherry-pick, revert or rebase is running. Conflicts without a marker (stash apply) have
 * nothing to abort, only changes to throw away, which asks for its own confirmation.
 */
export async function runAbort(c: FlowCtx): Promise<void> {
  const running = await c.svc.mergeState();
  if (!running) {
    if (!c.repo.state.mergeChanges.length) return;
    if (await c.ui.confirm(t('confirmDiscardAll'), t('discard'))) { await c.svc.discardAll(); await c.repo.status(); }
    return;
  }
  if (await c.ui.confirm(t(ABORT_TEXT[running.kind]), t(ABORT_BUTTON[running.kind]), undefined, t('back'))) { await c.svc.abort(running.kind); await c.repo.status(); }
}

/**
 * Apply a stash as Fork does: a checkbox decides whether the stash is deleted afterwards. It is kept when
 * the apply stops on conflicts, because the files are only half applied and the stash is the way back.
 */
export async function runApplyStash(c: FlowCtx, m: StashTarget): Promise<void> {
  const hash = await pickedStash(c, m);
  const picks = await c.ui.pickMany(
    [{ id: 'delete', label: t('optDeleteStash'), detail: t('optDeleteStashDetail'), picked: false }],
    { title: t('applyStashTitle'), placeHolder: t('applyStashHint'), action: t('apply'), facts: [[t('stashToApply'), `stash@{${await stashIndexNow(c, hash, m.name)}} ${stashLabel(m.name)}`]] },
  );
  if (!picks) return;
  const outcome = await c.svc.applyStash(hash);
  const drop = !outcome.conflicted && picks.length > 0;
  const index = drop ? await c.svc.stashIndex(hash) : undefined;
  if (index !== undefined) await c.api(c.repo.dropStash(index));
  await finish(c.ui, c.repo, outcome);
  if (drop && index === undefined) throw new Error(t('errStashGone', stashLabel(m.name)));
}

/** A stash as the view names it. `hash` pins it; `index` and `name` are what the view showed. */
export interface StashTarget { index: number; name: string; hash: string }

/**
 * The hash of the stash the user picked, after checking that it still exists. Positions shift whenever a stash is
 * pushed (terminal, autostash, another tool), so the stash is pinned by its hash and its index is looked up again right
 * before each Git call that needs one.
 */
async function pickedStash(c: FlowCtx, m: StashTarget): Promise<string> {
  await stashIndexNow(c, m.hash, m.name);
  return m.hash;
}

/** Where the stash `hash` is now; it may have moved or gone since the view was drawn or a dialog opened. */
async function stashIndexNow(c: FlowCtx, hash: string, name: string): Promise<number> {
  const index = await c.svc.stashIndex(hash);
  if (index === undefined) throw new Error(t('errStashGone', stashLabel(name)));
  return index;
}

/** Stashes chosen files. The Git extension does not hear of this at once, and the lists would show the files for seconds. */
export async function runStashFiles(c: FlowCtx, paths: string[], message: string): Promise<void> {
  await c.svc.stashFiles(paths, message);
  await c.repo.status();
}

export async function runStashAction(c: FlowCtx, m: StashTarget & { action: 'apply' | 'drop' | 'rename' }): Promise<void> {
  if (m.action === 'apply') return runApplyStash(c, m);
  const hash = await pickedStash(c, m);
  switch (m.action) {
    case 'drop':
      if (await c.ui.confirm(t('confirmDropStash', m.name), t('delete'))) await c.api(c.repo.dropStash(await stashIndexNow(c, hash, m.name)));
      return;
    case 'rename': {
      // As in Fork: show without the Git prefix ("On main: ") and save exactly the entered text
      const shownName = stashLabel(m.name);
      const message = await c.ui.input(t('promptStashName'), shownName);
      if (message && message !== shownName) await c.svc.renameStash(await stashIndexNow(c, hash, m.name), message);
    }
  }
}

// ---------- Changes ----------

type PatchAction = 'stage' | 'unstage' | 'discard';

/** stage: index forward · unstage: index backward · discard: working copy backward. */
export const patchMode = (action: PatchAction): { cached: boolean; reverse: boolean } =>
  ({ cached: action !== 'discard', reverse: action !== 'stage' });

const abs = (repo: Repository, rel: string) => path.join(repo.rootUri.fsPath, rel);

/** The change shown under `rel`: staged ones come from the index, the others from conflicts, working tree and untracked. */
export function findChange(repo: Repository, rel: string, staged: boolean): Change | undefined {
  const s = repo.state;
  const list = staged ? s.indexChanges : [...s.mergeChanges, ...s.workingTreeChanges, ...s.untrackedChanges];
  return list.find(x => repoRelative(repo.rootUri.fsPath, x.uri.fsPath) === rel);
}

/**
 * The diff of `rel` to build a patch from, once hunk `index` has been found to be the one the view showed (`expect`).
 * The patch is made of the file's bytes, read as Latin-1 so that every byte is one character and goes back unchanged
 * (`toBytes`); the view decodes the same diff as UTF-8, so the check does too. Where a textconv driver shows other text
 * than the file holds, the hunk is looked up in the view's diff, and the real one is taken only if it has the same
 * place and shape.
 */
async function patchSource(c: FlowCtx, rel: string, staged: boolean, index: number, context: number, expect: string[]): Promise<ParsedDiff> {
  const untracked = findChange(c.repo, rel, staged)?.status === Status.UNTRACKED;
  const diff = parseDiff((await c.svc.diffPatch(rel, staged, untracked, context)).toString('latin1'));
  const shown = (h: Hunk | undefined) => h && JSON.stringify(hunkBody(h).map(l => Buffer.from(l, 'latin1').toString('utf8')));
  if (shown(diff.hunks[index]) === JSON.stringify(expect)) return diff;
  const view = parseDiff(await c.svc.diffLocal(rel, staged, untracked, context));
  checkHunk(view, index, expect);
  const shape = (d: ParsedDiff) => {
    const h = d.hunks[index];
    return JSON.stringify([d.hunks.length, /^@@ [^@]* @@/.exec(h?.header ?? '')?.[0], h?.lines.map(l => l.t)]);
  };
  if (shape(view) !== shape(diff)) throw new Error(t('errHunkConverted'));
  return diff;
}

/** A patch built from a diff read as Latin-1, back to the bytes it was read from. */
const toBytes = (patch: string) => Buffer.from(patch, 'latin1');

/** Stage, unstage or (after asking) discard one hunk of the diff of `path`. */
export async function applyHunk(c: FlowCtx, m: { path: string; staged: boolean; index: number; action: PatchAction; context: number; expect: string[] }): Promise<void> {
  const diff = await patchSource(c, m.path, m.staged, m.index, m.context, m.expect);
  const patch = hunkPatch(diff, m.index);
  if (m.action === 'discard' && !(await c.ui.confirm(t('confirmDiscardHunk'), t('discard')))) return;
  await c.svc.apply(toBytes(patch), patchMode(m.action));
  await c.repo.status();
}

/** Stage, unstage or (after asking) discard single lines of one hunk; `lines` are indices into the hunk's lines. */
export async function applyLines(c: FlowCtx, m: { path: string; staged: boolean; hunk: number; lines: number[]; action: PatchAction; context: number; expect: string[] }): Promise<void> {
  const diff = await patchSource(c, m.path, m.staged, m.hunk, m.context, m.expect);
  const patch = linesPatch(diff, m.hunk, m.lines, m.action === 'stage' ? 'forward' : 'reverse');
  if (m.action === 'discard' && !(await c.ui.confirm(t('confirmDiscardLines', m.lines.length), t('discard')))) return;
  await c.svc.apply(toBytes(patch), { ...patchMode(m.action), recount: true });
  await c.repo.status();
}

/**
 * Throws away the changes to `paths` after asking. It does what vscode.git's discard does, but takes the names
 * literally: its `git checkout` and `git clean` read "[ab].txt" as a pattern that also matches a.txt and b.txt.
 * Untracked files go to the trash, as there (setting `git.discardUntrackedChangesToTrash`); where the trash is off they
 * are deleted, and where it fails only after a second question. Tracked files go back to what the index holds (staged
 * changes stay), submodules to the commit the repository records. Files in neither list (conflicts, staged only) stay.
 */
export async function discardFiles(c: FlowCtx, paths: string[]): Promise<void> {
  const label = paths.length === 1 ? `"${paths[0]}"` : t('nFiles', paths.length);
  // What each file is decides what happens to it, and the question says so: one read, before asking, for both. A file
  // that changes while the question is open is treated as it was asked about. At worst one staged meanwhile goes to
  // the trash; `git clean` leaves it alone, as one tracked by now, and `git checkout` refuses one no longer tracked.
  await c.repo.status();
  const s = c.repo.state, root = c.repo.rootUri.fsPath;
  const submodules = new Set((s.submodules ?? []).map(m => repoRelative(root, path.join(root, m.path))));
  const status = new Map([...s.workingTreeChanges, ...s.untrackedChanges].map(ch => [repoRelative(root, ch.uri.fsPath), ch.status]));
  const untracked: string[] = [], tracked: string[] = [], subs: string[] = [];
  for (const p of paths) {
    const st = status.get(p);
    if (submodules.has(p)) subs.push(p);
    else if (st === Status.UNTRACKED || st === Status.IGNORED) untracked.push(p);
    else if (st !== undefined) tracked.push(p);
  }
  // The question mentions new files only when there are some among the paths
  const question = !untracked.length ? 'confirmDiscardChanges' : c.ui.trashes() ? 'confirmDiscardFilesTrash' : 'confirmDiscardFiles';
  if (!(await c.ui.confirm(t(question, label), t('discard')))) return;
  await removeUntracked(c, untracked);
  await c.svc.discardTracked(tracked);
  await c.svc.updateSubmodules(subs);
  await c.repo.status();
}

/** Untracked files to the trash where vscode.git would use it; otherwise, or after asking when the trash fails, deleted. */
async function removeUntracked(c: FlowCtx, rels: string[]): Promise<void> {
  if (!rels.length) return;
  if (c.ui.trashes()) {
    try {
      await c.api(c.ui.trash(rels.map(p => abs(c.repo, p))));
      return;
    } catch {
      if (!(await c.ui.confirm(t('confirmDeleteForGood'), t('delete')))) return;
    }
  }
  await c.svc.deleteUntracked(rels);
}

export const stageFiles = (c: FlowCtx, paths: string[]) => c.api(c.repo.add(paths.map(p => abs(c.repo, p))));
export const unstageFiles = (c: FlowCtx, paths: string[]) => c.api(c.repo.revert(paths.map(p => abs(c.repo, p))));

// Same rules as the commit button in the webview (media/commitbox.js)
const { commitBlocker } = require('../../media/commitbox.js') as {
  commitBlocker(s: { message: string; amend: boolean; staged: number; merge?: { conflicts: number; kind?: string; rebase?: { refused?: boolean } } }): 'rebasing' | 'noMessage' | 'conflicts' | 'nothingStaged' | null;
};

const COMMIT_ERROR = { rebasing: 'errRebasing', noMessage: 'errNoMessage', conflicts: 'errConflicts', nothingStaged: 'errNothingStaged' } as const;

/** Commits what is staged; throws the reason when the commit box rules say no. */
export async function runCommit(c: FlowCtx, message: string, amend: boolean): Promise<void> {
  const s = c.repo.state;
  const merge = mergeInfo(await c.svc.mergeState(), s.mergeChanges.length, '');
  const blocker = commitBlocker({ message, amend, staged: s.indexChanges.length, merge });
  if (blocker) throw new Error(t(COMMIT_ERROR[blocker]));
  await c.api(c.repo.commit(message, { amend }));
  // Concluding a merge that a pull with autostash stopped: the staged files come back as staged
  await c.svc.afterCommit();
}

// ---------- Toolbar ----------

export async function runAction(c: FlowCtx, action: 'stash' | 'snapshot'): Promise<void> {
  const { repo, ui } = c;
  switch (action) {
    case 'stash': {
      const message = await ui.input(t('promptStashMsg'));
      if (message === undefined) return;
      return c.api(repo.createStash({ message: message || undefined, includeUntracked: true }));
    }
    case 'snapshot': {
      // Snapshot: save the state as a stash, working copy stays unchanged
      const message = await ui.input(t('promptSnapshotMsg'));
      if (message === undefined) return;
      // Without local changes Git saves nothing; stash@{0} would then be an older stash
      const before = await c.svc.stashTop();
      await c.api(repo.createStash({ message: message || undefined, includeUntracked: true }));
      const saved = await c.svc.stashTop();
      if (!saved || saved === before) { ui.info(t('noLocalChanges')); return; }
      // --index: staged changes stay staged (repo.applyStash does not know the option)
      await c.svc.applyStashWithIndex(saved);
      return repo.status();
    }
  }
}

/** Fetches from one remote, or from all; what is gone on the server is removed here, too. */
export async function runFetch(c: FlowCtx, remote?: string): Promise<void> {
  await c.progress('Fetch', () => c.api(c.repo.fetch(remote ? { remote, prune: true } : { all: true, prune: true })));
}

/**
 * What the pull dialog shows, from what the repository knows: the remote-tracking branches as the last fetch left them, no
 * network. It looks at what the local changes would meet, so that the dialog can say what the boxes will do before Git has
 * refused anything, and starts with what the user ticked the last time; the dialog never ticks a box on its own.
 * Where from: the choice of the open dialog (`source`), the remote branch of "Pull into" (`ref`), else the upstream.
 * Without an upstream, or with one that is gone (as far as the last fetch knows), no branch is chosen, on origin or else the
 * first remote (the upstream's when it was deleted). Undefined after telling the user when there is nothing to pull into or from.
 */
async function readPull(c: FlowCtx, o: { ref?: string; source?: PullSource } = {}): Promise<PullInfo | undefined> {
  const into = c.repo.state.HEAD?.name;
  if (!into) { c.ui.error(t('errPullDetached')); return undefined; }
  const remotes = c.repo.state.remotes.map(r => r.name);
  if (!remotes.length) { c.ui.error(t('errNoRemotes')); return undefined; }
  const refs = await c.svc.refs();
  const upstream = refs.find(r => r.kind === 'head' && r.name === into)?.upstream;
  const tracked = upstream ? splitRemoteBranch(remotes, upstream) : undefined;
  const chosen = o.source ?? (o.ref !== undefined ? splitRemoteBranch(remotes, o.ref) : tracked);
  const remote = chosen?.remote ?? (remotes.includes('origin') ? 'origin' : remotes[0]);
  if (!remotes.includes(remote) || (o.ref !== undefined && !chosen)) { c.ui.error(t('errPullSourceGone', o.ref ?? remote)); return undefined; }
  const exists = (s: PullSource) => refs.some(r => r.kind === 'remote' && r.name === `${s.remote}/${s.branch}`);
  const gone = !o.source && o.ref === undefined && tracked && !exists(tracked) ? upstream : undefined;
  const branch = gone ? undefined : chosen?.branch;
  if (branch !== undefined && !exists({ remote, branch })) { c.ui.error(t('errPullSourceGone', `${remote}/${branch}`)); return undefined; }
  await c.repo.status();
  const last = sanitizePullChoice(c.memory.get(PULL_CHOICE_KEY));
  return {
    into, remote, ...(branch !== undefined && { branch }), ...(gone && { gone }),
    remotes: remotes.map(name => ({
      name,
      branches: refs.filter(r => r.kind === 'remote' && splitRemoteBranch(remotes, r.name)?.remote === name).map(r => r.name.slice(name.length + 1)),
    })),
    rebase: await c.svc.pullRebases(into),
    ...(last && { last }), ...(branch !== undefined && await c.svc.pullPreview(`${remote}/${branch}`)),
  };
}

/** The dialog's next question after the user chose another remote or branch: read anew, or marked as unreadable (the user was told). */
async function readChoice(c: FlowCtx, shown: PullInfo, source: PullSource): Promise<PullInfo> {
  try {
    const next = await readPull(c, { source });
    // The branch pulled into stays the one the dialog was opened for: the pull refuses when another is checked out by then
    if (next) return { ...next, into: shown.into };
  } catch (e) {
    c.ui.error(String((e as Error).message ?? e));
  }
  return {
    into: shown.into, remotes: shown.remotes, rebase: shown.rebase, ...(shown.last && { last: shown.last }),
    remote: source.remote, ...(source.branch !== undefined && { branch: source.branch }), failed: true,
  };
}

/**
 * A pull, start to finish: ask, fetch, take in. The dialog opens at once with what is known here (nothing is fetched
 * for it, not even when another remote or branch is chosen in it: that is read from the refs again and asked anew); the
 * numbers are those of the last fetch. The fetch comes with the pull itself. The question is cancelled by whatever ends it
 * without an answer (a switch of the repository, a page that loads anew, Cancel), and then nothing happens.
 */
export async function runPull(c: FlowCtx, o: { ref?: string } = {}): Promise<void> {
  let info = await readPull(c, o);
  if (!info) return;
  let update = false;
  for (;;) {
    const answer = await c.ui.pull(info, update);
    if (!answer) return;
    if ('pull' in answer) return applyPull(c, info.into, answer.pull);
    info = await readChoice(c, info, answer.choose);
    update = true;
  }
}

/**
 * Fetches the remote (and prunes, as Fork does), then takes the branch into `into`, if that is still the one checked out.
 * Pulling from another branch than the upstream leaves the tracking alone. Conflicts are shown as after a merge or a rebase.
 */
async function applyPull(c: FlowCtx, into: string, o: { remote: string; branch: string; rebase: boolean; stash: boolean }): Promise<void> {
  const source = `${o.remote}/${o.branch}`;
  // The dialog is not trusted: only a remote of this repository is fetched
  if (!c.repo.state.remotes.some(r => r.name === o.remote)) { c.ui.error(t('errPullSourceGone', source)); return; }
  const otherBranch = async () => {
    const current = await c.svc.currentBranch();
    if (current === into) return false;
    c.ui.error(t('errPullOtherBranch', into, current ?? 'HEAD'));
    return true;
  };
  if (await otherBranch()) return;
  await runFetch(c, o.remote);
  // The fetch took time: the branch may have been switched meanwhile, and the prune may have removed the branch
  if (await otherBranch()) return;
  if (!(await c.svc.refs()).some(r => r.kind === 'remote' && r.name === source)) { c.ui.error(t('errPullSourceGone', source)); return; }
  await c.memory.set(PULL_CHOICE_KEY, { rebase: o.rebase, stash: o.stash });
  const outcome = await c.progress('Pull', () => c.svc.integrate(source, { rebase: o.rebase, autostash: o.stash }));
  await finish(c.ui, c.repo, outcome);
}

/** Creates a branch from HEAD and switches to it; its name, or undefined if the user cancelled. */
export async function runNewBranch(c: FlowCtx): Promise<string | undefined> {
  const name = await c.ui.input(t('promptBranch'));
  if (!name) return undefined;
  await c.api(c.repo.createBranch(name, true));
  return name;
}

/** Pushes a refspec; without a stored sign-in through the Git extension, as `runPush` does. */
async function pushRefspec(c: FlowCtx, remote: string, spec: string): Promise<void> {
  await c.progress('Push', async () => {
    try {
      await c.svc.pushRefspec(remote, spec);
    } catch (e) {
      if (!isAuthFailure(String((e as Error).message))) throw e;
      await c.api(c.repo.push(remote, spec));
    }
  });
}

/**
 * Splits a remote branch such as origin/feat/x by the names of the remotes, the longest first: a remote may be called
 * up/stream, next to one called up. Undefined when no remote fits.
 */
function splitRemoteBranch(remotes: string[], full: string): { remote: string; branch: string } | undefined {
  const remote = remotes.filter(n => full.startsWith(`${n}/`)).sort((a, b) => b.length - a.length)[0];
  return remote === undefined ? undefined : { remote, branch: full.slice(remote.length + 1) };
}

/** Splits a remote branch such as origin/feat/x; without a known remote, at the first slash. */
function remoteBranch(c: FlowCtx, full: string): { remote: string; branch: string } {
  const remote = splitRemoteBranch(c.repo.state.remotes.map(r => r.name), full)?.remote ?? full.split('/')[0];
  return { remote, branch: full.slice(remote.length + 1) };
}

function deleteRemoteBranch(c: FlowCtx, full: string): Promise<void> {
  const { remote, branch } = remoteBranch(c, full);
  return pushRefspec(c, remote, `:refs/heads/${branch}`);
}

/**
 * Deletes a local branch, on request with its remote branch. The warning counts what no other ref reaches, which is
 * what is really lost: a branch that is merged, or pushed and kept on the server, needs none. The remote branch goes
 * first, so that a refused push leaves everything in place.
 */
export async function runDeleteBranch(c: FlowCtx, name: string): Promise<void> {
  const refs = await c.svc.refs();
  const upstream = refs.find(r => r.kind === 'head' && r.name === name)?.upstream;
  const remote = refs.some(r => r.kind === 'remote' && r.name === upstream) ? upstream : undefined;
  const local = `refs/heads/${name}`;
  const lost = await c.svc.commitsOnlyOn(local, [local]);
  const lostWithRemote = remote ? await c.svc.commitsOnlyOn(local, [local, `refs/remotes/${remote}`]) : 0;
  const alsoRemote = remote && t('deleteAlsoRemote', remote);
  const answer = await c.ui.choose(
    t('confirmDeleteBranch', name),
    alsoRemote ? [t('delete'), alsoRemote] : [t('delete')],
    lost ? t('deleteLost', lost) : lostWithRemote ? t('deleteLostWithRemote', lostWithRemote) : undefined,
  );
  if (!answer) return;
  if (answer === alsoRemote) await deleteRemoteBranch(c, remote!);
  await c.svc.deleteBranch(name);
  await c.repo.status();
}

export async function runDeleteRemoteBranch(c: FlowCtx, full: string): Promise<void> {
  const ref = `refs/remotes/${full}`;
  const lost = await c.svc.commitsOnlyOn(ref, [ref]);
  if (!(await c.ui.confirm(t('confirmDeleteRemote', full), t('delete'), lost ? t('deleteLost', lost) : undefined))) return;
  await deleteRemoteBranch(c, full);
  await c.repo.status();
}

export async function runRenameBranch(c: FlowCtx, name: string): Promise<void> {
  const to = await c.ui.input(t('promptRenameBranch', name), name);
  if (!to || to === name) return;
  await c.svc.renameBranch(name, to);
  await c.repo.status();
}

/** Fork's Tracking menu as a pick list: remove the upstream, or pick another remote branch. */
export async function runTracking(c: FlowCtx, name: string): Promise<void> {
  const refs = await c.svc.refs();
  const upstream = refs.find(r => r.kind === 'head' && r.name === name)?.upstream;
  const items = [
    ...(upstream ? [{ label: t('trackingRemove'), target: undefined as string | undefined }] : []),
    ...refs.filter(r => r.kind === 'remote').map(r => ({
      label: r.name, target: r.name as string | undefined, description: r.name === upstream ? t('trackingCurrent') : undefined,
    })),
  ];
  if (!items.length) { c.ui.error(t('errNoRemoteBranches')); return; }
  const pick = await c.ui.pick(items, { title: t('trackingTitle', name) });
  if (!pick || pick.target === upstream) return;
  await c.svc.setUpstream(name, pick.target);
  await c.repo.status();
}

export async function runTagAt(c: FlowCtx, hash: string): Promise<void> {
  const name = await c.ui.input(t('promptTagAt', hash.slice(0, 7)));
  if (!name) return;
  await c.svc.createTag(name, hash);
  await c.repo.status();
}

/** One button per remote, since Git only learns whether a remote has the tag by asking it. The remote goes first, as for branches. */
export async function runDeleteTag(c: FlowCtx, name: string): Promise<void> {
  const remotes = c.repo.state.remotes.map(r => r.name);
  const alsoOn = remotes.map(r => t('deleteTagAlsoOn', r));
  const answer = await c.ui.choose(t('confirmDeleteTag', name), [t('delete'), ...alsoOn]);
  if (!answer) return;
  const remote = remotes[alsoOn.indexOf(answer)];
  if (remote) await pushRefspec(c, remote, `:refs/tags/${name}`);
  await c.svc.deleteTag(name);
  await c.repo.status();
}

export async function runPushTag(c: FlowCtx, name: string): Promise<void> {
  const remotes = c.repo.state.remotes.map(r => r.name);
  if (!remotes.length) { c.ui.error(t('errNoRemotes')); return; }
  const to = remotes.map(r => t('pushTagTo', r));
  const answer = await c.ui.choose(t('confirmPushTag', name), to);
  if (!answer) return;
  await pushRefspec(c, remotes[to.indexOf(answer)], `refs/tags/${name}`);
}

export async function runSavePatch(c: FlowCtx, hash: string, subject: string): Promise<void> {
  const name = subject.replace(/[^\p{L}\p{N}._]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || hash.slice(0, 7);
  const file = await c.ui.saveFile(path.join(c.repo.rootUri.fsPath, `${name}.patch`));
  if (file) await c.svc.savePatch(hash, file);
}

export async function runFastForward(c: FlowCtx, name: string): Promise<void> {
  await c.svc.fastForward(name);
  await c.repo.status();
}

/**
 * Pushes and returns what the server said when the push created the remote branch: that is when GitLab's link for a
 * merge request matters, every later push would only repeat it. Without a stored sign-in Git cannot ask anybody, so that case
 * goes through the Git extension, which can; its push does not report the server's answer, and it cannot send tags.
 */
export async function runPush(c: FlowCtx, o: PushOptions): Promise<string> {
  // A pre-push hook can run for a long time (tests, linting): its output is shown while it runs, not only afterwards
  const live = await c.svc.hasHook('pre-push') ? c.ui.liveOutput(t('hookOutputTitle', 'pre-push')) : undefined;
  const output = await c.progress('Push', async () => {
    try {
      return await c.svc.push(o, live);
    } catch (e) {
      if (o.tags || !isAuthFailure(String((e as Error).message))) throw e;
      await c.api(c.repo.push(o.remote, `${o.branch}:${o.remoteBranch}`, o.track, o.force ? ForcePushMode.ForceWithLease : undefined));
      return '';
    }
  });
  await c.repo.status();
  return createdRemoteBranch(output, o.remoteBranch) ? remoteMessages(output) : '';
}

/** The plain switch of the branch, with a progress notification. */
async function switchTo(c: FlowCtx, ref: string): Promise<void> {
  await c.progress(`Checkout ${ref}`, () => c.api(c.repo.checkout(ref)));
}

/**
 * A checkout, start to finish: prepare, ask, apply. Without local changes it switches at once; with them it asks what is
 * to become of them, as Fork does. With unmerged files there is nothing to choose: Git says why it refuses. The question
 * is cancelled by whatever ends it without an answer (a switch of the repository, a page that loads anew, Cancel), and
 * then nothing happens, so no answer reaches a repository other than the one it was asked for.
 */
export async function runCheckout(c: FlowCtx, ref: string): Promise<void> {
  await c.repo.status();
  if (ref === c.repo.state.HEAD?.name || !trackedChanges(c.repo).length || c.repo.state.mergeChanges.length) return switchTo(c, ref);
  const mode = await c.ui.checkout({ ref, stash: c.memory.get(CHECKOUT_STASH_KEY) === true, ...(await c.svc.checkoutPreview(ref)) });
  if (mode) await applyCheckout(c, ref, mode);
}

/** Switches, and does with the local changes what the user chose. */
async function applyCheckout(c: FlowCtx, ref: string, mode: CheckoutMode): Promise<void> {
  // Discarding is never remembered: it is chosen anew every time
  if (mode !== 'discard') await c.memory.set(CHECKOUT_STASH_KEY, mode === 'stash');
  if (mode === 'keep') return switchTo(c, ref);
  if (mode === 'discard') {
    const inTheWay = await c.progress(`Checkout ${ref}`, () => c.svc.checkoutDiscarding(ref));
    if (inTheWay.length) throw new Error(t('errUntrackedInWay', inTheWay.join(', ')));
    return c.repo.status();
  }
  const stashed = await c.svc.stashForSwitch(`Autostash before checkout of ${shown(ref)}`);
  try {
    await switchTo(c, ref);
  } catch (e) {
    // Not switched: the changes go straight back to where they were
    if (stashed) await c.svc.reapplyStash(stashed);
    await c.repo.status();
    throw e;
  }
  let outcome: Outcome | undefined;
  try {
    outcome = stashed ? await c.svc.reapplyStash(stashed) : undefined;
  } catch (e) {
    await c.repo.status();
    throw new Error(`${t('errStashKept')}\n${(e as Error).message}`);
  }
  await finish(c.ui, c.repo, outcome);
}

export async function runBranchAt(c: FlowCtx, hash: string): Promise<string | undefined> {
  const name = await c.ui.input(t('promptBranchAt', hash.slice(0, 7)));
  if (!name) return undefined;
  await c.api(c.repo.createBranch(name, true, hash));
  return name;
}
