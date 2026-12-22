/**
 * Scripts of the main view, in load order: helpers first, main.js last because it uses them.
 * webviewAssets.test.ts checks that this list and media/ agree.
 */
export const MAIN_SCRIPTS = [
  'repostamp.js', 'overlays.js', 'lanes.js', 'mergeresolve.js', 'selection.js', 'commitbox.js', 'menus.js', 'menukeys.js', 'linesel.js', 'avatar.js', 'activity.js',
  'mergebar.js', 'look.js', 'details.js', 'detailspane.js', 'localdiff.js', 'mergedialog.js', 'stashdialog.js', 'pushdialog.js', 'pulldialog.js', 'fetchdialog.js', 'conflictdialog.js', 'askdialog.js', 'checkoutdialog.js', 'reftree.js', 'nav.js', 'icons.js', 'imagediff.js', 'diffhtml.js', 'mergehtml.js', 'main.js',
] as const;

/**
 * Scripts of the view of the refs in the Activity Bar (refsView.ts): the tree, the menus and what they need (icons,
 * `esc` of diffhtml.js), refsview.js last.
 */
export const REFS_SCRIPTS = ['repostamp.js', 'icons.js', 'diffhtml.js', 'menus.js', 'menukeys.js', 'reftree.js', 'refsview.js'] as const;

/**
 * Scripts of the details tab (detailsPanel.ts): the pane of the graph view (detailspane.js, details.js) and what it
 * draws with, detailsview.js last.
 */
export const DETAILS_SCRIPTS = [
  'repostamp.js', 'icons.js', 'diffhtml.js', 'linesel.js', 'imagediff.js', 'avatar.js', 'look.js', 'details.js', 'menus.js', 'menukeys.js', 'detailspane.js', 'detailsview.js',
] as const;

/** Scripts of the rebase dialog (rebasePanel.ts). */
export const REBASE_SCRIPTS = ['rebaseplan.js', 'rebasedlg.js'] as const;

/** `<script>` tags for `names`; `uri` turns a file name into the address the webview loads it from. */
export const scriptTags = (names: readonly string[], nonce: string, uri: (file: string) => string): string =>
  names.map(n => `  <script nonce="${nonce}" src="${uri(n)}"></script>`).join('\n');
