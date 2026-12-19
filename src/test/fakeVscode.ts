/* eslint-disable @typescript-eslint/no-explicit-any */
import * as path from 'path';
import type { Repository } from '../git/git';

// A small stand-in for `vscode`, so that the real panel.ts and controller.ts can be loaded in Node. Importing this file
// installs it: import it before anything that requires `vscode`, and require those modules afterwards.

export class Emitter<T = void> {
  private ls: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => { this.ls.push(l); return { dispose: () => { this.ls = this.ls.filter(x => x !== l); } }; };
  fire(e: T) { for (const l of [...this.ls]) l(e); }
}

export const uri = (p: string) => ({ fsPath: p, path: p, scheme: 'file', toString: () => p });

/**
 * What the test does with the windows VS Code would open: the webview panel, and the error messages. `commands` holds
 * what the extension registered, `gitExtension` is what it finds as vscode.git.
 */
export const fakeWindow: {
  panel?: () => unknown; error?: (message: string) => void;
  commands: Map<string, () => unknown>; gitExtension?: unknown;
  /** The folders the user picks in the open dialog (undefined: cancelled), and the options of each dialog that was shown. */
  openDialog?: () => { fsPath: string }[] | undefined; openDialogs: unknown[];
  /** The button the user presses in a modal warning (undefined: dismissed), and the messages that were shown with what they offered. */
  warning?: (message: string, buttons: string[]) => string | undefined; warnings: { message: string; buttons: string[] }[];
  /** The commands that were executed, with their arguments. */
  executed: { command: string; args: unknown[] }[];
  /** What a command does, by its id (executeCommand otherwise does nothing). */
  handlers: Map<string, (...args: any[]) => unknown>;
  /** What was put on the clipboard, the addresses handed to the browser, and the information messages that were shown. */
  clipboard: string[]; external: string[]; informed: string[];
  /** The providers of webview views, by view id, with the options they were registered with. */
  views: Map<string, { provider: { resolveWebviewView(view: unknown, context: unknown, token: unknown): unknown }; options?: any }>;
  /** The serializers of webview panels, by view type: VS Code hands them the tabs it restores after a reload. */
  serializers: Map<string, { deserializeWebviewPanel(panel: unknown, state: unknown): PromiseLike<void> }>;
} = { commands: new Map(), views: new Map(), serializers: new Map(), openDialogs: [], warnings: [], executed: [], handlers: new Map(), clipboard: [], external: [], informed: [] };

const fakeVscode = {
  Uri: { joinPath: (b: { fsPath: string }, ...p: string[]) => uri(path.join(b.fsPath, ...p)), file: uri, parse: (s: string) => ({ toString: () => s }) },
  Range: class { constructor(public startLine: number, public startCharacter: number, public endLine = startLine, public endCharacter = startCharacter) {} },
  ViewColumn: { One: 1, Active: -1, Beside: -2 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1 },
  extensions: { getExtension: () => fakeWindow.gitExtension },
  window: {
    activeTextEditor: undefined,
    createStatusBarItem: () => ({ show() {}, dispose() {} }),
    // `shownWith`: where and how the panel was opened (its column, whether it took the focus); `viewType` and `title` as given
    createWebviewPanel: (viewType: string, title: string, show: unknown) => Object.assign(fakeWindow.panel!() as object, { shownWith: show, viewType, title }),
    registerWebviewViewProvider: (id: string, provider: any, options?: unknown) => {
      fakeWindow.views.set(id, { provider, options });
      return { dispose: () => { if (fakeWindow.views.get(id)?.provider === provider) fakeWindow.views.delete(id); } };
    },
    registerWebviewPanelSerializer: (viewType: string, serializer: any) => {
      fakeWindow.serializers.set(viewType, serializer);
      return { dispose: () => { if (fakeWindow.serializers.get(viewType) === serializer) fakeWindow.serializers.delete(viewType); } };
    },
    showErrorMessage: async (m: string) => { fakeWindow.error?.(m); return undefined; },
    showWarningMessage: async (message: string, ...rest: unknown[]) => {
      const buttons = rest.filter((x): x is string => typeof x === 'string');
      fakeWindow.warnings.push({ message, buttons });
      return fakeWindow.warning?.(message, buttons);
    },
    showOpenDialog: async (options: unknown) => { fakeWindow.openDialogs.push(options); return fakeWindow.openDialog?.()?.map(f => uri(f.fsPath)); },
    showInformationMessage: async (m: string) => { fakeWindow.informed.push(m); return undefined; },
    withProgress: (_o: unknown, fn: () => Promise<unknown>) => fn(),
    createOutputChannel: () => ({ clear() {}, show() {}, append() {}, dispose() {} }),
  },
  workspace: { getConfiguration: () => ({ get: (_k: string, d: unknown) => d }), workspaceFolders: undefined },
  commands: {
    executeCommand: async (command: string, ...args: unknown[]) => { fakeWindow.executed.push({ command, args }); return fakeWindow.handlers.get(command)?.(...args); },
    registerCommand: (id: string, fn: () => unknown) => { fakeWindow.commands.set(id, fn); return { dispose: () => fakeWindow.commands.delete(id) }; },
  },
  env: { language: 'en', clipboard: { writeText: async (text: string) => { fakeWindow.clipboard.push(text); } }, openExternal: async (target: { toString(): string }) => { fakeWindow.external.push(target.toString()); return true; } },
};
const Module = require('module') as { _load: (req: string, ...rest: unknown[]) => unknown };
const load = Module._load;
Module._load = function (req: string, ...rest: unknown[]) { return req === 'vscode' ? fakeVscode : load.call(this, req, ...rest); };

/**
 * Gives a FakeRepo what the Source Control view adds to a repository: whether it is selected there, and the events of
 * that selection and of the state. Returns the emitter of the selection, which fires when the user clicks it.
 */
export function inScm(repo: Repository, selected: boolean): Emitter {
  const r = repo as any;
  const e = new Emitter();
  r.ui = { selected, onDidChange: e.event };
  r.state.onDidChange = new Emitter().event;
  return e;
}

/**
 * The Git extension's API over these repositories, with the events of one more repository opening and one closing.
 * `openRepository` is what the API does with a folder (the default finds no repository).
 */
export function fakeGit(repos: Repository[], opened = new Emitter<unknown>(), closed = new Emitter<unknown>(), openRepository: (folder: { fsPath: string }) => Promise<unknown> = async () => null) {
  return {
    repositories: repos, git: { path: 'git' }, toGitUri: (u: unknown) => u,
    onDidOpenRepository: opened.event, onDidCloseRepository: closed.event, openRepository,
  } as any;
}

/** The extension context: where the extension lies, and a globalState in memory. */
export function fakeContext() {
  const memory = new Map<string, unknown>();
  return { extensionUri: uri(path.join(__dirname, '..', '..')), globalState: { get: (k: string) => memory.get(k), update: async (k: string, v: unknown) => { memory.set(k, v); } } } as any;
}
