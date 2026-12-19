import { promises as fs } from 'fs';
import * as path from 'path';
import { parseStagedRaw, restoreIndexInfo, type StagedEntry } from './operations';
import { t } from '../shared/i18n';

/** What `.git/bonsai-rebase/staged.json` holds: the files staged before an autostash, which operation noted them, and HEAD then. */
interface StagedNote {
  op: 'merge' | 'rebase';
  head: string;
  entries: StagedEntry[];
}

/** What the leftovers need from the repository; `GitService` provides it. */
export interface LeftoversHost {
  root: string;
  run(args: string[], stdin?: string | Buffer, okCodes?: number[]): Promise<string>;
  /** Whether a rebase is running (its directory is there). */
  rebaseRunning(): Promise<boolean>;
  /** Whether a merge, cherry-pick, revert or rebase waits (marker ref or rebase directory). */
  operationOpen(): Promise<boolean>;
  hasUnmerged(): Promise<boolean>;
}

/** The operation as the leftovers see it: `conflicted` and `stopped` mean it is still waiting for the user. */
export interface Ended {
  conflicted?: boolean;
  stopped?: string;
}

/**
 * What a rebase or a pull leaves in `.git/bonsai-rebase` and when it goes: the message files of an interactive rebase
 * and, with autostash, the note of the staged files. Git brings an autostash back with `stash apply`, which leaves
 * everything unstaged (new files excepted), so the staged entries are noted before the operation and staged again
 * afterwards. The note says which operation made it and where HEAD was, so that another operation (one started in a
 * terminal, say) does not take it for its own.
 *
 * Life cycle: `begin` before the operation, then one of `end` (the operation returned), `failedToStart` (it threw),
 * `afterCommit` (the user committed the merge), `afterAbort`. Best effort throughout: if anything is off, the files
 * simply stay unstaged.
 */
export class Leftovers {
  constructor(private readonly host: LeftoversHost) {}

  /** Where the message files of an interactive rebase live; they must outlast a stop on conflicts. */
  private async dir(): Promise<string> {
    return path.resolve(this.host.root, (await this.host.run(['rev-parse', '--git-path', 'bonsai-rebase'])).trim());
  }

  private async clear(): Promise<void> {
    await fs.rm(await this.dir(), { recursive: true, force: true });
  }

  /**
   * Before a rebase or merge: refuses while a rebase runs (its plan directory belongs to it; Git would refuse the new
   * one only after the directory was cleared; throws a message for the user), clears old leftovers, and with
   * `autostash` notes the staged files. `plan` makes the directory and returns it, for the files of an interactive rebase.
   */
  async begin(op: StagedNote['op'], o: { autostash: boolean; plan?: boolean }): Promise<string | undefined> {
    if (await this.host.rebaseRunning()) throw new Error(t('errRebaseRunning'));
    await this.clear();
    let dir: string | undefined;
    if (o.plan) {
      dir = await this.dir();
      await fs.mkdir(dir, { recursive: true });
    }
    if (o.autostash) await this.note(op);
    return dir;
  }

  /**
   * The operation returned: staged files come back as staged, the leftovers go. Not while it waits for conflicts to be
   * resolved, or after a failed command of the todo list; but conflicts from a stash that came back after the end of
   * the operation leave nothing to wait for. `noted` says which rev is the commit HEAD was on when the files were
   * noted, for a run that continues a stopped one; without it the caller is the run that made the note.
   */
  async end<T extends Ended>(outcome: T, op: StagedNote['op'], noted?: string): Promise<T> {
    if (!(outcome.conflicted || outcome.stopped) || !(await this.host.operationOpen())) {
      await this.restore(op, noted === undefined ? undefined : this.notedAt(noted));
      await this.clear();
    }
    return outcome;
  }

  /** A rebase that fails without starting leaves nothing behind that should outlast the error; a running one keeps its files. */
  async failedToStart(): Promise<void> {
    if (!(await this.host.rebaseRunning())) await this.clear();
  }

  /**
   * After a commit made in Bonsai: if it concluded a merge that a pull with autostash had stopped on conflicts, Git has
   * just brought the stash back unstaged, and the noted files are staged again. A note that no running operation needs
   * any more goes.
   */
  async afterCommit(): Promise<void> {
    if (await this.host.operationOpen()) return; // an amend during a rebase, say: the note belongs to the rebase
    await this.restore('merge', async noted =>
      await this.notedAt('HEAD^1')(noted) && !!(await this.host.run(['rev-parse', '-q', '--verify', 'HEAD^2'], undefined, [1])).trim());
    await this.clear();
  }

  /**
   * After `merge --abort` or `rebase --abort`, which put the autostash back unstaged as well. HEAD is back where the
   * merge started; after a rebase that is ORIG_HEAD, which the rebase set when it started.
   */
  async afterAbort(op: StagedNote['op']): Promise<void> {
    await this.restore(op, this.notedAt(op === 'merge' ? 'HEAD' : 'ORIG_HEAD'));
    await this.clear();
  }

  /** Whether `rev` is the commit HEAD was on when the staged files were noted. */
  private notedAt(rev: string): (noted: string) => Promise<boolean> {
    return async noted => (await this.host.run(['rev-parse', '-q', '--verify', `${rev}^{commit}`], undefined, [1])).trim() === noted;
  }

  private async note(op: StagedNote['op']): Promise<void> {
    const entries = parseStagedRaw(await this.host.run(['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames']));
    if (!entries.length) return;
    const head = (await this.host.run(['rev-parse', '-q', '--verify', 'HEAD'], undefined, [1])).trim();
    const dir = await this.dir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'staged.json'), JSON.stringify({ op, head, entries } satisfies StagedNote));
  }

  /**
   * Stages the noted files again if the note is `op`'s. `ours` decides whether it is this run's, from the HEAD it
   * noted. Best effort: if anything is off (conflicts from the stash, changed files), the files simply stay unstaged.
   */
  private async restore(op: StagedNote['op'], ours?: (noted: string) => Promise<boolean>): Promise<void> {
    try {
      const note: StagedNote = JSON.parse(await fs.readFile(path.join(await this.dir(), 'staged.json'), 'utf8'));
      if (note.op !== op || (ours && !(await ours(note.head)))) return;
      const { entries } = note;
      if (!entries.length || await this.host.hasUnmerged()) return;
      const heads = new Map<string, string>();
      for (let i = 0; i < entries.length; i += 200) {
        const chunk = entries.slice(i, i + 200).map(e => e.path); // ls-tree takes plain paths, not pathspecs
        for (const rec of (await this.host.run(['ls-tree', '-z', 'HEAD', '--', ...chunk])).split('\0')) {
          const m = /^\d+ \w+ ([0-9a-f]+)\t(.*)$/s.exec(rec);
          if (m) heads.set(m[2], m[1]);
        }
      }
      const info = restoreIndexInfo(entries, heads);
      if (info) await this.host.run(['update-index', '-z', '--index-info'], info);
    } catch { /* nothing noted, or not restorable */ }
  }
}
