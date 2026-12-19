import { lang, strings, t } from '../shared/i18n';
import { REFS_TO_HOST_TYPES } from '../window/protocol';
import { REFS_SCRIPTS, scriptTags } from './webviewAssets';

/** What the page of the view of the refs needs from the host; like pageHtml, it knows nothing of VS Code. */
export interface RefsPageOptions {
  /** Lets the scripts through; a fresh one per page. */
  nonce: string;
  /** Where the webview may load styles from (`webview.cspSource`). */
  cspSource: string;
  /** Address of main.css: the view looks like the sidebar of the graph view. */
  css: string;
  /** Turns a file name of media/ into the address the webview loads it from. */
  uri: (file: string) => string;
}

/**
 * The view of the refs in the Activity Bar: the repository (a menu to switch, add and close), the two entries that lead into the graph view, the filter and the tree.
 * It loads no picture, so its policy allows none. `allowed` tells the page what a list of the refs may send
 * (REFS_TO_HOST_TYPES): its menus leave out every entry that sends anything else.
 */
export function refsViewHtml(o: RefsPageOptions): string {
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');
  return /* html */ `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${o.cspSource}; script-src 'nonce-${o.nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${o.css}">
</head>
<body class="refsview">
  <div id="repo-bar"><button id="repo-btn" type="button" title="${t('repository')}" aria-haspopup="menu"><span class="ico" data-icon="repo"></span><span id="repo-name"></span><span class="ico" data-icon="chevDown"></span></button></div>
  <div id="norepo" hidden><p>${t('noRepoHint')}</p><button id="add-repo" type="button">${t('addRepoEntry')}</button></div>
  <nav id="nav">
    <div class="nav-item" data-view="changes"><span class="ico" data-icon="changes"></span>${t('navChanges')}<span class="count" id="changes-count"></span></div>
    <div class="nav-item" data-view="graph"><span class="ico" data-icon="commits"></span>${t('navCommits')}</div>
  </nav>
  <input id="ref-filter" type="search" placeholder="${t('filterRefs')}">
  <div id="refs"></div>
  <div id="menu" hidden></div>
  <div id="error" hidden></div>
  <script type="application/json" id="i18n">${json({ ...strings, _lang: lang })}</script>
  <script type="application/json" id="allowed">${json(REFS_TO_HOST_TYPES)}</script>
${scriptTags(REFS_SCRIPTS, o.nonce, o.uri)}
</body>
</html>`;
}
