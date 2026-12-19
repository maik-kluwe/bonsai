import { AsyncLocalStorage } from 'async_hooks';
import * as path from 'path';
import { ActivityLog, ActivityRecorder, describeAction, formatCommand, isWriteCommand } from './activityLog';
import { READ_ONLY_TYPES, UNBOUND_TYPES, handleRepoMessage, isRepoMessage, type MessageCtx } from './messages';
import { sameRoot } from '../shared/paths';
import type { ToHost, ToWebview } from './protocol';

/** The activity log entry the running action belongs to; Git commands and API calls find it here without being passed it. */
export const currentAction = new AsyncLocalStorage<ActivityRecorder | undefined>();

/** The trace of a Git command: one that changes something is noted in the running action. */
export function recordCommand(args: string[], stdout: string, stderr: string, ok: boolean): void {
  if (!isWriteCommand(args)) return;
  currentAction.getStore()?.commands.push({ command: formatCommand(args), output: [stdout, stderr].filter(s => s.trim()).join('\n'), ok });
}

/** Marks the running action as done through the Git extension API, whose command line we do not see. */
export function viaApi<T>(call: Promise<T>): Promise<T> {
  const rec = currentAction.getStore();
  if (rec) rec.api = true;
  return call;
}

/** What the window and the view state are asked to do; the rest of a message's way is in {@link Dispatcher}. */
export interface DispatchHost<R> {
  /** The repository shown now, and its root path. */
  shown(): { repo: R; root: string } | undefined;
  /** A message that would have changed something was meant for another repository than the one shown, and is dropped. */
  dropped(title: string): void;
  /**
   * Messages that are about the view and its state, not about the repository: they need no repository, and no refresh
   * follows them. Returns whether it took the message.
   */
  own(m: ToHost): Promise<boolean>;
  /**
   * Messages that need the window (editors, the clipboard, dialogs) and a repository. `done`: taken, nothing follows;
   * `refresh`: taken, and the state is read afterwards; undefined: not one of them, it acts on the repository.
   */
  window(m: ToHost, repo: R): Promise<'done' | 'refresh' | undefined>;
  /** What the handlers of the repository messages work with. */
  ctx(repo: R): MessageCtx;
  /** To the views, routed as the host does it (`targets` in routing.ts). */
  post(m: ToWebview): void;
  /** An action failed: the user is told. */
  failed(message: string): void;
  /** Reads the state again and sends it; not waited for. */
  refresh(): void;
}

/**
 * The way of a message of the view that needs no VS Code: the stamp is checked, an action is logged, a message that acts
 * on the repository is run, a failed read is answered, and after an action the state is read again. What needs the
 * window or the state of the views comes in through the {@link DispatchHost}. The controller and the scenario tests
 * both use it.
 */
export class Dispatcher<R> {
  constructor(private readonly host: DispatchHost<R>, readonly activity: ActivityLog) {}

  async receive(m: ToHost): Promise<void> {
    const host = this.host;
    const described = describeAction(m);
    // Sent for the repository the view showed before a switch, before the view had heard of it
    if (m.root !== undefined && !UNBOUND_TYPES.includes(m.type) && !sameRoot(m.root, host.shown()?.root)) {
      if (described) host.dropped(described.title);
      return;
    }
    // Runs again inside logged(); the recorder is then set and the message is handled for real
    if (described && !currentAction.getStore()) return this.logged(described, () => this.receive(m)).catch(() => undefined);
    const shown = host.shown();
    try {
      if (await host.own(m)) return;
      if (!shown) return;
      const outcome = await host.window(m, shown.repo);
      if (outcome === 'done') return;
      if (outcome === undefined && isRepoMessage(m)) {
        await handleRepoMessage(m, host.ctx(shown.repo));
        if (READ_ONLY_TYPES.includes(m.type)) return;
      }
    } catch (e) {
      const message = String((e as Error).message ?? e);
      const rec = currentAction.getStore();
      if (rec) rec.error = message;
      host.failed(message);
      // The view waits for the answer of a question that only reads (details, the inputs of the merge dialog …): it is told
      if ((READ_ONLY_TYPES as readonly string[]).includes(m.type)) host.post({ type: 'error', message });
    }
    // No waiting: what the action changed is known by now. The reading commands are not part of the action.
    void currentAction.run(undefined, () => host.refresh());
  }

  /**
   * Runs `fn` and adds what it did to the activity log. Errors are logged and thrown on. `root`: the repository the
   * action started in, as another one may be shown by the time it ends.
   */
  async logged<T>(desc: { title: string; subtitle?: string }, fn: () => Promise<T>, root = this.host.shown()?.root): Promise<T> {
    const rec = new ActivityRecorder();
    const name = root ? path.basename(root) : '';
    try {
      return await currentAction.run(rec, fn);
    } catch (e) {
      rec.error ??= String((e as Error).message ?? e);
      throw e;
    } finally {
      const entry = this.activity.record(desc, name, rec);
      if (entry) this.host.post({ type: 'activity', entries: this.activity.entries });
    }
  }
}
