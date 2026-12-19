import * as vscode from 'vscode';
import { detailsViewHtml } from './detailsViewHtml';
import { t } from '../shared/i18n';
import type { BonsaiController } from '../window/controller';
import type { Surface } from '../window/routing';

/**
 * The details pane of the graph view in an editor tab of its own, which the user can move to another window: a
 * `Surface` of kind `details` on the controller of the extension. It shows what the graph view has selected; closing
 * it detaches the surface, and the pane under the list of the graph view comes back.
 */
export class BonsaiDetailsPanel implements vscode.Disposable {
  static readonly viewType = 'bonsai.details';
  static current: BonsaiDetailsPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly surface: Surface;

  /** Opens the tab beside the graph view, or brings it to the front; the focus stays in the graph view. */
  static show(ctx: vscode.ExtensionContext, controller: BonsaiController) {
    if (BonsaiDetailsPanel.current) {
      BonsaiDetailsPanel.current.panel.reveal(undefined, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(BonsaiDetailsPanel.viewType, t('detailsTitle'), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
    });
    BonsaiDetailsPanel.current = new BonsaiDetailsPanel(ctx, controller, panel);
  }

  /**
   * VS Code brings the tab back after a reload of the window (`WebviewPanelSerializer`), without its page: it gets the
   * page anew and shows what the graph view selects. There is one details tab; a second one restored is closed.
   */
  static restore(ctx: vscode.ExtensionContext, controller: BonsaiController, panel: vscode.WebviewPanel) {
    if (BonsaiDetailsPanel.current) { panel.dispose(); return; }
    // VS Code keeps the options the tab was made with; said again, they cannot be older than this version's
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')] };
    panel.title = t('detailsTitle'); // the language of VS Code may have changed meanwhile
    BonsaiDetailsPanel.current = new BonsaiDetailsPanel(ctx, controller, panel);
  }

  private constructor(ctx: vscode.ExtensionContext, private readonly controller: BonsaiController, private readonly panel: vscode.WebviewPanel) {
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    this.surface = {
      kind: 'details',
      get visible() { return panel.visible; },
      post: msg => panel.webview.postMessage(msg),
    };
    panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    const w = panel.webview;
    w.html = detailsViewHtml({
      nonce: Math.random().toString(36).slice(2) + Date.now().toString(36),
      cspSource: w.cspSource,
      css: String(w.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'))),
      uri: file => String(w.asWebviewUri(vscode.Uri.joinPath(media, file))),
    });
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      // Hidden, it asks for nothing; shown again, it gets what was selected meanwhile
      panel.onDidChangeViewState(() => this.controller.detailsVisibility()),
      w.onDidReceiveMessage((m: unknown) => this.controller.receive(m, this.surface)),
    );
    this.controller.attach(this.surface);
  }

  /** "Show here" in the graph view: the tab goes, and with it (onDidDispose) its surface. */
  close() {
    this.panel.dispose();
  }

  /** The tab is closed: its surface goes, the controller stays. */
  dispose() {
    if (BonsaiDetailsPanel.current !== this) return;
    BonsaiDetailsPanel.current = undefined;
    this.controller.detach(this.surface);
    this.disposables.forEach(d => d.dispose());
  }
}
