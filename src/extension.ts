import * as vscode from 'vscode';
import type { API, GitExtension } from './git/git';
import { BonsaiPanel } from './views/panel';
import { BonsaiController } from './window/controller';
import { BonsaiDetailsPanel } from './views/detailsPanel';
import { RefsViewProvider } from './views/refsView';
import { t } from './shared/i18n';

export async function activate(ctx: vscode.ExtensionContext) {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  const gitExt = ext && (ext.isActive ? ext.exports : await ext.activate());
  if (!gitExt?.enabled) {
    vscode.window.showWarningMessage(t('gitDisabled'));
    return;
  }
  const git: API = gitExt.getAPI(1);

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.text = '$(git-merge) Bonsai';
  statusItem.tooltip = t('openBonsaiTip');
  statusItem.command = 'bonsai.open';
  statusItem.show();

  // Made on the first use (the tab or the view of the refs), not on activation; it outlives the tab, so reopened it
  // keeps its caches
  let controller: BonsaiController | undefined;
  const theController = (): BonsaiController => {
    if (!controller) {
      const made = controller = new BonsaiController(ctx, git);
      ctx.subscriptions.push(made);
      // The view of the refs asked to show something, or one of its actions asks a question: the tab shows it
      made.openGraph = preserveFocus => BonsaiPanel.show(ctx, made, preserveFocus);
      // The details pane of the graph view in a tab of its own, and back
      made.openDetails = () => BonsaiDetailsPanel.show(ctx, made);
      made.closeDetails = () => BonsaiDetailsPanel.current?.close();
    }
    return controller;
  };
  ctx.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand('bonsai.open', () => BonsaiPanel.show(ctx, theController())),
    vscode.window.registerWebviewViewProvider(RefsViewProvider.viewType, new RefsViewProvider(ctx, theController), { webviewOptions: { retainContextWhenHidden: true } }),
    // After a reload of the window VS Code brings the tabs back without their pages: they get them anew
    vscode.window.registerWebviewPanelSerializer(BonsaiPanel.viewType, {
      deserializeWebviewPanel: async panel => BonsaiPanel.restore(ctx, theController(), panel),
    }),
    vscode.window.registerWebviewPanelSerializer(BonsaiDetailsPanel.viewType, {
      deserializeWebviewPanel: async panel => BonsaiDetailsPanel.restore(ctx, theController(), panel),
    }),
    { dispose: () => BonsaiPanel.current?.dispose() },
    { dispose: () => BonsaiDetailsPanel.current?.dispose() },
  );
}

export function deactivate() {}
