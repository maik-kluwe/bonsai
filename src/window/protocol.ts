import type { ActivityEntry } from './activityLog';
import type { ParsedDiff } from '../git/diff';
import type { CheckoutPreview, CommitDetails, ConflictSide, GitService, PullPreview } from '../git/gitService';
import type { ImagePair } from '../git/images';
import type { RefsData, Snapshot } from '../data/snapshot';

/**
 * Messages between the extension host and its webviews: the graph view (media/main.js), lists of the refs and the
 * details tab. This
 * file is the contract: the host is type-checked against it, and protocol.test.ts checks that main.js sends and
 * handles exactly these types.
 */

/**
 * The repository a message is about, by its root path. The view stamps every message with the one it shows (from the
 * first `repos` on; `selectRepo` and `closeRepo` keep their own `root`), and the host drops one meant for a repository it no longer
 * shows. The host stamps its answers with the repository they belong to (all but `repos`, `activity` and `look`), and
 * the view drops those that are not about the one it shows.
 */
export interface RepoStamp { root?: string }

/** Webview -> host. */
export type ToHost = RepoStamp & (
  | { type: 'ready' }
  | { type: 'selectRepo'; root: string }
  /** From a list of the refs: the host asks for a folder and opens the repository in it (or the one above it), then shows it. */
  | { type: 'addRepo' }
  /** From a list of the refs: closes the repository `root`, as Source Control does; the folder and its files stay. The host asks first when it has changes or a running action. */
  | { type: 'closeRepo'; root: string }
  | { type: 'refresh' }
  /** The list reached its end and the log may hold more commits. */
  | { type: 'loadMore' }
  /** The look of the diff toolbar, kept by the host so that it survives a reload. */
  | { type: 'saveLook'; look: LookState }
  | { type: 'action'; action: 'stash' | 'snapshot' | 'branch' }
  /** From one remote, or from all of them without `remote`; branches that are gone on the server are removed. */
  | { type: 'fetch'; remote?: string }
  /**
   * The Pull button and "Pull <upstream>". The host asks (`ask` with a `pull` question, from what is known locally, without
   * fetching) and waits for the `answer`; the pull itself fetches. "Pull into" names a remote branch such as origin/feat/x
   * as `ref`, which the dialog starts with.
   */
  | { type: 'pull'; ref?: string }
  | { type: 'push'; branch: string; remote: string; remoteBranch: string; track: boolean; tags: boolean; force: boolean }
  | { type: 'openUrl'; url: string }
  | { type: 'details'; hash: string; stash?: boolean }
  | { type: 'fileDiff'; hash: string; parent?: string; path: string; oldPath?: string; base?: string; target?: string; /** Lines of context around a change (git's -U); the default of 3 when absent */ context?: number; /** git's -w: whitespace differences do not count (read-only views only) */ ignoreSpace?: boolean }
  | { type: 'openDiff'; hash: string; parent?: string; path: string; oldPath?: string; status: string; base?: string; target?: string }
  /** A branch or commit. With local changes the host asks (`ask` with a `checkout` question) and waits for the `answer`. */
  | { type: 'checkout'; ref: string }
  | { type: 'createBranchAt'; hash: string }
  /** A local branch; the host asks, and offers to delete its remote branch along with it. */
  | { type: 'deleteBranch'; name: string }
  /** A remote branch such as origin/feat/x, on the server. */
  | { type: 'deleteRemoteBranch'; name: string }
  | { type: 'renameBranch'; name: string }
  /** Choose or remove the upstream of a local branch; the host offers the remote branches. */
  | { type: 'setTracking'; name: string }
  | { type: 'createTagAt'; hash: string }
  /** The host asks, and offers to delete the tag on a remote as well. */
  | { type: 'deleteTag'; name: string }
  /** The host asks to which remote. */
  | { type: 'pushTag'; name: string }
  /** Moves a local branch that is not checked out to its upstream; Git refuses anything but a fast-forward. */
  | { type: 'fastForward'; name: string }
  | { type: 'copy'; text: string }
  /** `hash` pins the stash; `index` and `name` are what the view showed. */
  | { type: 'stashAction'; action: 'apply' | 'drop' | 'rename'; index: number; name: string; hash: string }
  | { type: 'stashFiles'; paths: string[]; message: string }
  | { type: 'stage' | 'unstage' | 'discard'; paths: string[] }
  | { type: 'openChange'; path: string; staged: boolean }
  /** `line` (from 1) puts the cursor there; with `staged` it counts in the index, and the host finds it in the working copy. */
  | { type: 'openFile'; path: string; line?: number; staged?: boolean }
  | { type: 'loadDiff'; path: string; staged: boolean; /** Lines of context (git's -U); the default of 3 when absent */ context?: number }
  /** `context` is the one the shown diff was made with; `index` and `hunk` count in that diff, so it is required. `expect` is the body of that hunk on screen (`hunkBody`): the host refuses when the hunk at that position says something else by now. */
  | { type: 'hunk'; path: string; staged: boolean; index: number; action: 'stage' | 'unstage' | 'discard'; context: number; expect: string[] }
  /** Single changed lines of one hunk; `lines` are indices into the hunk's lines. */
  | { type: 'lines'; path: string; staged: boolean; hunk: number; lines: number[]; action: 'stage' | 'unstage' | 'discard'; context: number; expect: string[] }
  | { type: 'resolveUsing'; side: 'ours' | 'theirs'; paths: string[] }
  | { type: 'mergeEditor'; path: string }
  | { type: 'mergeInputs'; path: string }
  | { type: 'mergeResolve'; path: string; content: string }
  | { type: 'mergeAbort' }
  /** Merge a branch name or commit hash into the current branch; the host asks for the options. */
  | { type: 'merge'; ref: string }
  | { type: 'cherryPick'; hash: string }
  | { type: 'revert'; hash: string }
  /** Move the current branch to a commit; the host asks for soft, mixed or hard. */
  | { type: 'reset'; hash: string }
  /** Replay the current branch onto a commit or branch; the host asks for the options. */
  | { type: 'rebase'; ref: string }
  /** Opens the dialog of an interactive rebase of the current branch, starting at this commit. */
  | { type: 'interactiveRebase'; hash: string }
  /** The same dialog for the commits of the current branch that `ref` does not have, replayed onto `ref`. */
  | { type: 'interactiveRebaseOnto'; ref: string }
  /** Opens a multi-file diff of a commit against the working tree. */
  | { type: 'compareLocal'; hash: string }
  | { type: 'copyCommitInfo'; hash: string }
  /** Asks where and writes the commit as a patch; `subject` proposes the file name. */
  | { type: 'savePatch'; hash: string; subject: string }
  | { type: 'rebaseContinue' }
  | { type: 'rebaseSkip' }
  | { type: 'commit'; message: string; amend: boolean }
  | { type: 'lastMessage' }
  | { type: 'recentMessages' }
  /** The activity popup was opened and wants the log. */
  | { type: 'activity' }
  /** What the user answered to the question `id` of an `ask`; without a value they cancelled. */
  | { type: 'answer'; id: number; value?: Answer }
  /** From a list of the refs: the graph view shows this ref or view; the host opens it when it is closed. From the details tab: a parent commit. */
  | { type: 'reveal'; target: RevealTarget }
  /** From the graph view: the commit or stash its list has selected, or none; the host hands it to the details tab. */
  | { type: 'selection'; selection: DetailsSelection | null }
  /** The graph view's details pane moves into a tab of its own (opened, or brought to the front)… */
  | { type: 'openDetails' }
  /** … and back: the host closes that tab. */
  | { type: 'closeDetails' });

/** What the details tab shows: a commit, or a stash (`stash`, with its place in the list as `index`). */
export interface DetailsSelection { hash: string; stash?: boolean; index?: number }

/** A received selection with nothing but its known fields; null when it is none. */
export function sanitizeSelection(v: unknown): DetailsSelection | null {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  if (typeof o.hash !== 'string' || !o.hash) return null;
  return {
    hash: o.hash,
    ...(o.stash === true && { stash: true }),
    ...(typeof o.index === 'number' && Number.isInteger(o.index) && o.index >= 0 && { index: o.index }),
  };
}

/** What a `reveal` shows: the commit of a ref (a stash whose base is not loaded in the details), a commit, or Local Changes or the commit list. */
export type RevealTarget =
  | { kind: 'ref'; refKind: 'head' | 'remote' | 'tag' | 'stash'; name: string; hash: string }
  | { kind: 'commit'; hash: string }
  | { kind: 'view'; view: 'changes' | 'graph' };

/** A received target with nothing but its known fields; undefined when it is none. */
export function sanitizeRevealTarget(v: unknown): RevealTarget | undefined {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  if (o.kind === 'view') return o.view === 'changes' || o.view === 'graph' ? { kind: 'view', view: o.view } : undefined;
  if (o.kind === 'commit') return typeof o.hash === 'string' && o.hash ? { kind: 'commit', hash: o.hash } : undefined;
  if (o.kind !== 'ref' || typeof o.name !== 'string' || typeof o.hash !== 'string') return undefined;
  return o.refKind === 'head' || o.refKind === 'remote' || o.refKind === 'tag' || o.refKind === 'stash'
    ? { kind: 'ref', refKind: o.refKind, name: o.name, hash: o.hash }
    : undefined;
}

/** The text of a field, the indexes of the chosen buttons or entries, or what the pull dialog decided. */
export type Answer = string | number[] | PullAnswer;

/** A question the view shows in a window of its own (`Ui` in ui.ts; the list kinds are its pick and pickMany). */
export type Question =
  | { kind: 'buttons'; message: string; buttons: string[]; detail?: string; /** The text of the way back, where "Cancel" would read like the main button */ back?: string }
  | { kind: 'input'; message: string; value?: string }
  | {
    kind: 'one' | 'many'; title: string; hint?: string; /** The text of the main button */ action?: string; /** Rows of name and value above the list */ facts?: [string, string][];
    items: { label: string; description?: string; detail?: string; picked?: boolean }[];
  }
  /** Fork's checkout dialog; answered with the index of the chosen `CHECKOUT_MODES` entry. */
  | { kind: 'checkout'; info: CheckoutInfo }
  /**
   * The pull dialog. It is answered with a `PullAnswer`: either the pull, or another remote or branch, which the host reads
   * and asks again with `update` (the dialog stays open and keeps its boxes). An `update` that no dialog waits for in the
   * view is answered with nothing.
   */
  | { kind: 'pull'; info: PullInfo; update?: true };

/** Parsed diff as the webview renders it. */
export interface DiffPayload {
  binary: boolean;
  hunks: { header: string; lines: ParsedDiff['hunks'][number]['lines'] }[];
  /** The two sides of a changed picture (png, jpg …); absent for other files */
  images?: ImagePair;
}

export const diffPayload = (d: ParsedDiff, images?: ImagePair): DiffPayload => ({
  binary: d.binary,
  hunks: d.hunks.map(h => ({ header: h.header, lines: h.lines })),
  ...(images && { images }),
});

/** The repositories, and the one shown. */
type ReposMessage = { type: 'repos'; repos: { root: string; name: string }[]; selected?: string };
type ErrorMessage = { type: 'error'; message: string };
/** Every list of the refs marks the new branch once it is in the data; the graph view also selects its commit. */
type BranchCreatedMessage = { type: 'branchCreated'; name: string };
type DetailsMessage = { type: 'details'; details: CommitDetails };
/** Diff of one file of a commit, shown inline under the file in the details pane. */
type FileDiffMessage = { type: 'fileDiff'; hash: string; path: string; /** As asked for, so the view can tell the answer from an outdated one */ context?: number; ignoreSpace?: boolean } & DiffPayload;
/** The saved look of the diff toolbar, sent once the view is ready. */
type LookMessage = { type: 'look'; look: LookState | undefined };

/** Host -> webview: to the graph view, to a list of the refs or to the details tab (`kind` of the surface, routing.ts). */
export type ToWebview = ToGraph | ToRefs | ToDetails;

/** Host -> a list of the refs: the refs of the data packet (`RefsData`), the repositories, a new branch, and errors. */
export type ToRefs = RepoStamp & (RefsData | ReposMessage | BranchCreatedMessage | ErrorMessage);

/**
 * Host -> the details tab (media/detailsview.js): what the graph view has selected, the answers to its own requests,
 * the look of the diff toolbar, the repositories and errors.
 */
export type ToDetails = RepoStamp & (ReposMessage | { type: 'selection'; selection: DetailsSelection | null } | DetailsMessage | FileDiffMessage | LookMessage | ErrorMessage);

/** Host -> the graph view (media/main.js). */
export type ToGraph = RepoStamp & (
  | Snapshot
  | ReposMessage
  | DetailsMessage
  | FileDiffMessage
  /** Diff of a local change, shown next to the lists. */
  | { type: 'diff'; path: string; staged: boolean; missing: true }
  | { type: 'diff'; path: string; staged: boolean; conflict: true; sides?: { ours: ConflictSide; theirs: ConflictSide } }
  | ({ type: 'diff'; path: string; staged: boolean; untracked: boolean; context?: number } & DiffPayload)
  | { type: 'mergeInputs'; path: string; result: Awaited<ReturnType<GitService['mergeInputs']>> }
  | { type: 'lastMessage'; message: string }
  | { type: 'recentMessages'; messages: string[] }
  | { type: 'committed' }
  /** The whole log, newest first; sent when asked for and after every new entry. */
  | { type: 'activity'; entries: readonly ActivityEntry[] }
  | LookMessage
  /** Whether the details tab is open and visible: then the pane under the list only says so. */
  | { type: 'detailsTab'; shown: boolean }
  /** Whether a view of the refs is open and visible: then the sidebar, which shows the same, is hidden. */
  | { type: 'refsView'; shown: boolean }
  /** The repository changed, the lists did not: a file on them may have, so the diff on screen is read again. */
  | { type: 'recheck' }
  /** Shows a window with a question; answered with `answer`. */
  | { type: 'ask'; id: number; question: Question }
  /** What the server said to a push (GitLab's link for a merge request). */
  | { type: 'pushResult'; output: string }
  /** An operation stopped on conflicts: which files, and what Git printed. */
  | { type: 'conflicts'; files: string[]; output: string }
  | BranchCreatedMessage
  /** What a list of the refs asked to show (ToHost `reveal`); the view waits for its first data packet. */
  | { type: 'reveal'; target: RevealTarget }
  | ErrorMessage);

/** What becomes of the local changes: left as they are, stashed and reapplied, discarded. The answer of the dialog is an index into this list. */
export const CHECKOUT_MODES = ['keep', 'stash', 'discard'] as const;
export type CheckoutMode = typeof CHECKOUT_MODES[number];

/** What the checkout dialog needs. */
export interface CheckoutInfo extends CheckoutPreview {
  /** The branch or commit to switch to. */
  ref: string;
  /** "Stash and reapply" was chosen the last time. */
  stash: boolean;
}

/** A remote and the name of a branch on it (main for origin/main); without a branch when none is chosen. */
export interface PullSource { remote: string; branch?: string }

/**
 * What the pull dialog needs: the remotes and their branches, the choice, what the local changes would meet (when a
 * branch is chosen), and whether the user's Git setting is to rebase. All of it is what the repository knows without
 * asking the server: the numbers are those of the last fetch.
 */
export interface PullInfo extends PullSource, Partial<PullPreview> {
  /** The remotes and the names of their branches, read after the fetch; the host splits the names, as a remote may be called up/stream. */
  remotes: { name: string; branches: string[] }[];
  /** The upstream, such as origin/feat, when it was deleted on the server: then no branch is chosen. */
  gone?: string;
  /** The checked-out branch. */
  into: string;
  /** What the Git settings say; the dialog starts with this when the user has not chosen yet. */
  rebase: boolean;
  /** What the user ticked the last time they pulled. */
  last?: PullChoice;
  /** The remote and branch chosen could not be read: nothing can be pulled until another choice is made. */
  failed?: true;
}

/** What the pull dialog answers: the pull as chosen, or another remote or branch (the host reads it and asks again). */
export type PullAnswer =
  | { pull: { remote: string; branch: string; rebase: boolean; stash: boolean } }
  | { choose: PullSource };

/** A received answer with nothing but its known fields; undefined when it is none. */
export function sanitizePullAnswer(v: unknown): PullAnswer | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined);
  if (typeof o.pull === 'object' && o.pull !== null) {
    const p = o.pull as Record<string, unknown>;
    const remote = str(p.remote), branch = str(p.branch);
    return remote && branch && typeof p.rebase === 'boolean' && typeof p.stash === 'boolean' ? { pull: { remote, branch, rebase: p.rebase, stash: p.stash } } : undefined;
  }
  if (typeof o.choose === 'object' && o.choose !== null) {
    const c = o.choose as Record<string, unknown>;
    const remote = str(c.remote), branch = str(c.branch);
    return remote ? { choose: { remote, ...(branch && { branch }) } } : undefined;
  }
  return undefined;
}

/** The two boxes of the pull dialog. */
export interface PullChoice { rebase: boolean; stash: boolean }

/** What a stored choice may hold: two booleans, or nothing. */
export function sanitizePullChoice(v: unknown): PullChoice | undefined {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  return typeof o.rebase === 'boolean' && typeof o.stash === 'boolean' ? { rebase: o.rebase, stash: o.stash } : undefined;
}

/** Look of the diff toolbar: show spaces, show line endings, wrap lines, ignore whitespace, lines of context (null = the whole file). */
export interface LookState { ws: boolean; eol: boolean; wrap: boolean; iws: boolean; ctx: number | null }

/** What a stored or received look may hold: booleans, and a whole number of context lines or null; anything else falls back. */
export function sanitizeLook(v: unknown): LookState {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const ctx = o.ctx === null ? null : typeof o.ctx === 'number' && Number.isInteger(o.ctx) && o.ctx >= 0 ? Math.min(o.ctx, 100000) : 3;
  return { ws: o.ws === true, eol: o.eol === true, wrap: o.wrap === true, iws: o.iws === true, ctx };
}

/** Runtime lists of the message types; `satisfies` makes the compiler fail when a union member is missing here. */
export const TO_HOST_TYPES = Object.keys({
  ready: 0, selectRepo: 0, addRepo: 0, closeRepo: 0, refresh: 0, loadMore: 0, saveLook: 0, action: 0, fetch: 0, pull: 0, push: 0, openUrl: 0, details: 0, fileDiff: 0, openDiff: 0, checkout: 0, createBranchAt: 0, deleteBranch: 0, deleteRemoteBranch: 0, renameBranch: 0, setTracking: 0, createTagAt: 0, deleteTag: 0, pushTag: 0, fastForward: 0,
  copy: 0, stashAction: 0, stashFiles: 0, stage: 0, unstage: 0, discard: 0, openChange: 0, openFile: 0, loadDiff: 0, hunk: 0, lines: 0,
  resolveUsing: 0, mergeEditor: 0, mergeInputs: 0, mergeResolve: 0, mergeAbort: 0, merge: 0, cherryPick: 0, revert: 0, reset: 0, rebase: 0, interactiveRebase: 0, interactiveRebaseOnto: 0, compareLocal: 0, copyCommitInfo: 0, savePatch: 0, rebaseContinue: 0, rebaseSkip: 0, commit: 0, lastMessage: 0, recentMessages: 0, activity: 0, answer: 0,
  reveal: 0, selection: 0, openDetails: 0, closeDetails: 0,
} satisfies Record<ToHost['type'], 0>);

/**
 * What the host runs when a list of the refs sends it: what a list of branches, tags and stashes needs, its context
 * menus (`ref`, `stash`, `dropBranch` in media/menus.js) included. Anything else from such a surface is ignored. The
 * answers of the dialogs (`answer`, `push`) come from the graph view, which shows the dialogs.
 */
export const REFS_TO_HOST_TYPES = Object.keys({
  ready: 0, selectRepo: 0, addRepo: 0, closeRepo: 0, refresh: 0, fetch: 0, pull: 0, checkout: 0, createBranchAt: 0, deleteBranch: 0, deleteRemoteBranch: 0, renameBranch: 0, setTracking: 0,
  createTagAt: 0, deleteTag: 0, pushTag: 0, fastForward: 0, stashAction: 0, merge: 0, rebase: 0, interactiveRebaseOnto: 0, copy: 0, reveal: 0,
} satisfies Partial<Record<ToHost['type'], 0>>) as ToHost['type'][];

/**
 * What the host runs when the details tab sends it: its requests for a commit and its diffs, what its file menu
 * (`detailFile` in media/menus.js) sends, the look of its toolbar, and `reveal` of a parent commit in the graph view.
 * It selects nothing itself (the graph view does) and acts on nothing.
 */
export const DETAILS_TO_HOST_TYPES = Object.keys({
  ready: 0, details: 0, fileDiff: 0, openDiff: 0, copy: 0, saveLook: 0, reveal: 0,
} satisfies Partial<Record<ToHost['type'], 0>>) as ToHost['type'][];

export const TO_GRAPH_TYPES = Object.keys({
  data: 0, repos: 0, pushResult: 0, conflicts: 0, branchCreated: 0, details: 0, fileDiff: 0, diff: 0, mergeInputs: 0, lastMessage: 0, recentMessages: 0, committed: 0, activity: 0, look: 0, recheck: 0, ask: 0, reveal: 0, error: 0,
  detailsTab: 0, refsView: 0,
} satisfies Record<ToGraph['type'], 0>);

export const TO_REFS_TYPES = Object.keys({ refsData: 0, repos: 0, branchCreated: 0, error: 0 } satisfies Record<ToRefs['type'], 0>);

export const TO_DETAILS_TYPES = Object.keys({ repos: 0, selection: 0, details: 0, fileDiff: 0, look: 0, error: 0 } satisfies Record<ToDetails['type'], 0>);

export const TO_WEBVIEW_TYPES = [...new Set([...TO_GRAPH_TYPES, ...TO_REFS_TYPES, ...TO_DETAILS_TYPES])];

/** Cheap shape check for messages arriving from the webview: an object with a known `type`. Fields are not validated. */
export const isToHost = (m: unknown): m is ToHost =>
  typeof m === 'object' && m !== null && TO_HOST_TYPES.includes((m as { type?: string }).type as string);
