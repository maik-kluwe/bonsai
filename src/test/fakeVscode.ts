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
  /** The providers of webview views, by view id, with the options they were registered with. */
  views: Map<string, { provider: { resolveWebviewView(view: unknown, context: unknown, token: unknown): unknown }; options?: any }>;
  /** The serializers of webview panels, by view type: VS Code hands them the tabs it restores after a reload. */
  serializers: Map<string, { deserializeWebviewPanel(panel: unknown, state: unknown): PromiseLike<void> }>;
} = { commands: new Map(), views: new Map(), serializers: new Map() };

const fakeVscode = {
  Uri: { joinPath: (b: { fsPath: string }, ...p: string[]) => uri(path.join(b.fsPath, ...p)), file: uri, parse: (s: string) => ({ toString: () => s }) },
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
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    withProgress: (_o: unknown, fn: () => Promise<unknown>) => fn(),
    createOutputChannel: () => ({ clear() {}, show() {}, append() {}, dispose() {} }),
  },
  workspace: { getConfiguration: () => ({ get: (_k: string, d: unknown) => d }), workspaceFolders: undefined },
  commands: {
    executeCommand: async () => undefined,
    registerCommand: (id: string, fn: () => unknown) => { fakeWindow.commands.set(id, fn); return { dispose: () => fakeWindow.commands.delete(id) }; },
  },
  env: { language: 'en', clipboard: { writeText: async () => {} }, openExternal: async () => true },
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

/** The Git extension's API over these repositories, with the event of one more repository opening. */
export function fakeGit(repos: Repository[], opened = new Emitter<unknown>()) {
  return {
    repositories: repos, git: { path: 'git' }, toGitUri: (u: unknown) => u,
    onDidOpenRepository: opened.event, onDidCloseRepository: new Emitter().event,
  } as any;
}

/** The extension context: where the extension lies, and a globalState in memory. */
export function fakeContext() {
  const memory = new Map<string, unknown>();
  return { extensionUri: uri(path.join(__dirname, '..', '..')), globalState: { get: (k: string) => memory.get(k), update: async (k: string, v: unknown) => { memory.set(k, v); } } } as any;
}
