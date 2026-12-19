import * as vscode from 'vscode';
import { pageHtml } from './pageHtml';
import type { BonsaiController } from '../window/controller';
import type { Surface } from '../window/routing';

/**
 * The editor tab of Bonsai: the webview and its page. What it shows and does is the controller's, which outlives the tab:
 * closing it only detaches its surface.
 */
export class BonsaiPanel implements vscode.Disposable {
  static readonly viewType = 'bonsai';
  static current: BonsaiPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  /** Opt-in to Gravatar, read when the panel opens: the page security policy has to allow the images. */
  private readonly gravatar = vscode.workspace.getConfiguration('bonsai').get<boolean>('gravatar', false);
  /** The tab as the controller sees it: the graph view, with the questions and dialogs. */
  private readonly surface: Surface;

  /** Opens the tab, or brings it to the front; `preserveFocus` leaves the focus where it is (the view of the refs). */
  static show(ctx: vscode.ExtensionContext, controller: BonsaiController, preserveFocus = false) {
    if (BonsaiPanel.current) {
      BonsaiPanel.current.panel.reveal(undefined, preserveFocus);
      return;
    }
    const panel = vscode.window.createWebviewPanel(BonsaiPanel.viewType, 'Bonsai', { viewColumn: vscode.ViewColumn.One, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
    });
    BonsaiPanel.current = new BonsaiPanel(ctx, controller, panel);
  }

  /**
   * VS Code brings the tab back after a reload of the window (`WebviewPanelSerializer`), without its page: it gets the
   * page anew, as if opened. There is one tab of Bonsai; a second one restored is closed.
   */
  static restore(ctx: vscode.ExtensionContext, controller: BonsaiController, panel: vscode.WebviewPanel) {
    if (BonsaiPanel.current) { panel.dispose(); return; }
    // VS Code keeps the options the tab was made with; said again, they cannot be older than this version's
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')] };
    BonsaiPanel.current = new BonsaiPanel(ctx, controller, panel);
  }

  private constructor(ctx: vscode.ExtensionContext, private readonly controller: BonsaiController, private readonly panel: vscode.WebviewPanel) {
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    this.surface = {
      kind: 'graph',
      get visible() { return panel.visible; },
      post: msg => panel.webview.postMessage(msg),
      setTitle: title => { panel.title = title; },
    };
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    this.panel.webview.html = this.html(media);

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.onDidChangeViewState(e => { if (e.webviewPanel.visible) this.controller.wake(); }),
      this.panel.webview.onDidReceiveMessage((m: unknown) => this.controller.receive(m, this.surface)),
    );
    this.controller.opened();
    this.controller.attach(this.surface);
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

  /** The tab is closed: its surface goes, the controller stays for the next one. */
  dispose() {
    this.controller.detach(this.surface);
    BonsaiPanel.current = undefined;
    this.disposables.forEach(d => d.dispose());
  }
}
