import { lang, strings } from '../shared/i18n';
import { DETAILS_TO_HOST_TYPES } from '../window/protocol';
import { DETAILS_SCRIPTS, scriptTags } from './webviewAssets';

/** What the page of the details tab needs from the host; like pageHtml, it knows nothing of VS Code. */
export interface DetailsPageOptions {
  /** Lets the scripts through; a fresh one per page. */
  nonce: string;
  /** Where the webview may load styles from (`webview.cspSource`). */
  cspSource: string;
  /** Address of main.css: the tab looks like the pane under the list of the graph view. */
  css: string;
  /** Turns a file name of media/ into the address the webview loads it from. */
  uri: (file: string) => string;
}

/**
 * The details tab: the pane of the graph view (tabs Commit and Changes) on a page of its own. Changed pictures come as
 * `data:` addresses, so the policy allows those; authors show as initials, without Gravatar. `allowed` tells the page
 * what it may send (DETAILS_TO_HOST_TYPES).
 */
export function detailsViewHtml(o: DetailsPageOptions): string {
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');
  return /* html */ `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${o.cspSource}; script-src 'nonce-${o.nonce}'; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${o.css}">
</head>
<body class="detailsview">
  <div id="details" class="empty collapsed"></div>
  <div id="menu" hidden></div>
  <div id="error" hidden></div>
  <script type="application/json" id="i18n">${json({ ...strings, _lang: lang })}</script>
  <script type="application/json" id="allowed">${json(DETAILS_TO_HOST_TYPES)}</script>
${scriptTags(DETAILS_SCRIPTS, o.nonce, o.uri)}
</body>
</html>`;
}
