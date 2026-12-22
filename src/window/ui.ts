import * as vscode from 'vscode';
import { t } from '../shared/i18n';
import type { CheckoutInfo, CheckoutMode, PullAnswer, PullInfo } from './protocol';

/** An entry of a pick list; the same shape VS Code's QuickPick takes. */
export interface PickItem {
  label: string;
  description?: string;
  detail?: string;
  picked?: boolean;
}

/** What a list is asked with. `action` and `facts` are shown by Bonsai's own window only. */
export interface PickOptions {
  title: string;
  placeHolder?: string;
  /** The text of the main button. */
  action?: string;
  /** Rows of name and value above the list. */
  facts?: [string, string][];
}

/** The checkout dialog: what is to become of the local changes; undefined if cancelled. Only Bonsai's own window shows it. */
export interface CheckoutUi {
  checkout(info: CheckoutInfo): Promise<CheckoutMode | undefined>;
}

/**
 * The pull dialog: what is known of the pull, and what the user decided (the pull, or another remote or branch; undefined if
 * cancelled). `update` says that it is the answer to a choice made in the open dialog. Only Bonsai's own window shows it.
 */
export interface PullUi {
  pull(info: PullInfo, update?: boolean): Promise<PullAnswer | undefined>;
}

/**
 * Everything the flows ask of the user. The panel asks in windows of its own (prompts.ts), the windows without a view of
 * theirs use VS Code dialogs, and the tests answer from a script; that is why the flows in flows.ts can run against a real Git repository without a window.
 */
export interface Ui {
  /** Modal question with one way to say yes (the button text). `back` names the way out where "Cancel" would read like the yes. */
  confirm(message: string, action: string, detail?: string, back?: string): Promise<boolean>;
  /** Modal question with several answers; the button pressed, or undefined if the dialog was dismissed. */
  choose(message: string, buttons: string[], detail?: string): Promise<string | undefined>;
  /** An operation stopped on conflicts: the files, and what Git printed. The banner in the panel takes over from there. */
  conflicts(output: string, files: string[]): Promise<void>;
  error(message: string): void;
  /** A hint that is no error, such as "nothing to do". */
  info(message: string): void;
  /** Text input; undefined if cancelled. */
  input(prompt: string, value?: string): Promise<string | undefined>;
  pick<T extends PickItem>(items: T[], o: PickOptions): Promise<T | undefined>;
  pickMany<T extends PickItem>(items: T[], o: PickOptions): Promise<T[] | undefined>;
  /** Save dialog starting at `defaultPath`; the chosen path, or undefined if cancelled. */
  saveFile(defaultPath: string): Promise<string | undefined>;
  /**
   * Opens the Output panel on `title` (emptied) for a command that takes a while and has something to say on the way,
   * such as a pre-push hook. The returned function adds text to it.
   */
  liveOutput(title: string): (text: string) => void;
  /** Whether discarded untracked files go to the trash, as vscode.git decides it (its setting, no remote window, no snap). */
  trashes(): boolean;
  /** Moves files (absolute paths) to the trash; throws when that fails. */
  trash(files: string[]): Promise<void>;
}

export const vscodeUi: Ui = {
  async confirm(message, action, detail, back) {
    if (back) {
      const yes: vscode.MessageItem = { title: action };
      return (await vscode.window.showWarningMessage(message, { modal: true, detail }, yes, { title: back, isCloseAffordance: true })) === yes;
    }
    return !!(await vscode.window.showWarningMessage(message, { modal: true, detail }, action));
  },
  choose(message, buttons, detail) {
    return Promise.resolve(vscode.window.showWarningMessage(message, { modal: true, detail }, ...buttons));
  },
  // The panel shows its own dialog (BonsaiPanel); this is for the windows that have none, such as the rebase plan
  async conflicts(output) {
    await vscode.window.showWarningMessage(t('conflictGitOutput'), { modal: true, detail: output });
  },
  error(message) {
    void vscode.window.showErrorMessage(message);
  },
  info(message) {
    void vscode.window.showInformationMessage(message);
  },
  input(prompt, value) {
    return Promise.resolve(vscode.window.showInputBox({ prompt, value }));
  },
  pick(items, o) {
    return Promise.resolve(vscode.window.showQuickPick(items, o));
  },
  async pickMany(items, o) {
    const picks = await vscode.window.showQuickPick(items, { ...o, canPickMany: true });
    return picks && [...picks];
  },
  async saveFile(defaultPath) {
    return (await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(defaultPath) }))?.fsPath;
  },
  liveOutput(title) {
    const channel = outputChannel(title);
    channel.clear();
    channel.show(true); // the Bonsai panel keeps the focus
    return text => channel.append(text);
  },
  trashes() {
    // The same test as vscode.git's: a remote window or a snap has no trash it could reach
    const snap = process.platform === 'linux' && !!process.env.SNAP && !!process.env.SNAP_REVISION;
    return vscode.workspace.getConfiguration('git').get<boolean>('discardUntrackedChangesToTrash', true) && vscode.env.remoteName === undefined && !snap;
  },
  async trash(files) {
    for (const file of files) await vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true });
  },
};

const channels = new Map<string, vscode.OutputChannel>();
/** One channel per title for the whole session; a new one for every push would fill the list in the Output panel. */
function outputChannel(title: string): vscode.OutputChannel {
  let channel = channels.get(title);
  if (!channel) channels.set(title, channel = vscode.window.createOutputChannel(title));
  return channel;
}
