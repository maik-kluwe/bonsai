import * as vscode from 'vscode';
import { refsViewHtml } from './refsViewHtml';
import type { BonsaiController } from '../window/controller';
import type { Surface } from '../window/routing';

/**
 * The view of the refs in Bonsai's container of the Activity Bar: a list of the refs (`Surface` of kind `refs`) on the
 * controller of the extension. VS Code resolves it when it first shows, and again after it was disposed (moved to
 * another place, say): every resolve attaches a surface of its own, and its end detaches it.
 */
export class RefsViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'bonsai.refs';

  /** `controller` makes the controller on first use, as `bonsai.open` does. */
  constructor(private readonly ctx: vscode.ExtensionContext, private readonly controller: () => BonsaiController) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const controller = this.controller();
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    const w = view.webview;
    w.options = { enableScripts: true, localResourceRoots: [media] };
    w.html = refsViewHtml({
      nonce: Math.random().toString(36).slice(2) + Date.now().toString(36),
      cspSource: w.cspSource,
      css: String(w.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'))),
      uri: file => String(w.asWebviewUri(vscode.Uri.joinPath(media, file))),
    });
    const surface: Surface = {
      kind: 'refs',
      get visible() { return view.visible; },
      post: msg => w.postMessage(msg),
      // The name of the repository in the header of the view: it has no dropdown
      setTitle: (_title, repoName) => { view.description = repoName; },
    };
    const disposables = [
      w.onDidReceiveMessage((m: unknown) => controller.receive(m, surface)),
      // What changed while it was hidden (and no other view was visible) has not been read; the graph view shows its own
      // sidebar while this one cannot be seen
      view.onDidChangeVisibility(() => { if (view.visible) controller.wake(); controller.refsVisibility(); }),
    ];
    view.onDidDispose(() => {
      controller.detach(surface);
      disposables.forEach(d => d.dispose());
    });
    controller.attach(surface);
  }
}
