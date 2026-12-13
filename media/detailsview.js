// @ts-check
// The details tab (src/detailsPanel.ts): the pane under the list of the graph view on a page of its own, from the same
// module (media/detailspane.js). It shows what the graph view has selected (`selection`, through the host) and asks
// the host itself for the commit and its diffs. It may send only some types (DETAILS_TO_HOST_TYPES in
// src/protocol.ts, given by the page as `allowed`). A click on a parent commit selects it in the graph view (`reveal`).
(function () {
  const vscodeApi = acquireVsCodeApi();
  /** The repository on screen, as the last `repos` named it; undefined before the first one. */
  let shownRoot = /** @type {string | undefined} */ (undefined);
  /** Every message to the host names the repository on screen (`root`), as in media/main.js. */
  const vscode = {
    postMessage: (/** @type {any} */ m) => vscodeApi.postMessage(shownRoot === undefined ? m : { root: shownRoot, ...m }),
    getState: () => vscodeApi.getState(),
    setState: (/** @type {any} */ s) => vscodeApi.setState(s),
  };
  /** Root paths of one repository may differ in spelling: a trailing separator, the case on Windows (`sameRoot` in src/paths.ts). */
  const rootKey = (/** @type {string} */ r) => { const s = r.replace(/[\\/]+$/, ''); return /^[a-z]:|\\/i.test(s) ? s.toLowerCase() : s; };
  const sameRoot = (/** @type {string | undefined} */ a, /** @type {string | undefined} */ b) => a !== undefined && b !== undefined && rootKey(a) === rootKey(b);

  const w = /** @type {any} */ (window);
  const { ICONS } = w.BonsaiIcons;
  const { createDiffBody, esc } = w.BonsaiDiffHtml;
  const { createLineSelection } = w.BonsaiLineSel;
  const { createImageDiff } = w.BonsaiImageDiff;
  const { initials, hue } = w.BonsaiAvatar;
  const { createLook } = w.BonsaiLook;
  const { createDetails } = w.BonsaiDetails;
  const { createMenus } = w.BonsaiMenus;
  const { createDetailsPane, formatDate } = w.BonsaiDetailsPane;

  const json = (/** @type {string} */ id) => JSON.parse(document.getElementById(id)?.textContent ?? 'null');
  /** Translations come from the host (German or English, depending on the VS Code language). */
  const L = json('i18n') ?? {};
  const t = (/** @type {string} */ k, /** @type {any[]} */ ...a) => String(L[k] ?? k).replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)] ?? ''));
  /** What the details tab may send (DETAILS_TO_HOST_TYPES). */
  const allowed = /** @type {string[]} */ (json('allowed') ?? []);
  const menus = createMenus(t);

  // The tab keeps the open tab of the pane and what it shows (vscode.getState): moved to another window, the page loads anew
  const keep = (/** @type {any} */ st) => vscode.setState({ ...(vscode.getState() ?? {}), ...st });
  const kept = vscode.getState() ?? {};

  const $ = (/** @type {string} */ s) => /** @type {HTMLElement} */ (document.querySelector(s));
  const details = $('#details'), menu = $('#menu'), errorEl = $('#error');
  /** @param {HTMLElement} el @param {string} sel */
  const closest = (el, sel) => /** @type {HTMLElement | null} */ (el.closest(sel));

  const post = (/** @type {any} */ m) => vscode.postMessage(m);
  const look = createLook(post);
  const pane = createDetails({ post, look, tab: kept.tab });
  const imageDiff = createImageDiff({ t, locale: L._lang });
  imageDiff.attach(document);
  const diffBody = createDiffBody({ t, lineSel: createLineSelection(), images: imageDiff });

  /** What the graph view has selected, as the host said; null: nothing. */
  /** @type {{ hash: string, stash?: boolean, index?: number } | null} */
  let selection = null;

  const view = createDetailsPane({
    el: details, t, esc, ICONS, pane, look, diffBody,
    // Initials only: the tab loads no picture from the network
    avatar: (/** @type {string} */ name, /** @type {string} */ email) => `<span class="av h${hue(email || name)}">${esc(initials(name))}</span>`,
    fmtDate: (/** @type {number} */ s) => formatDate(s, L._lang),
    stashIndex: (/** @type {string} */ h) => (selection?.hash === h && selection.stash ? selection.index ?? 0 : undefined),
    tools: () => '',
    onTool: () => false,
    onTab: () => {},
    layout: () => keep({ tab: pane.tab }),
    onParent: (/** @type {string} */ hash) => post({ type: 'reveal', target: { kind: 'commit', hash } }),
    post,
    showMenu,
    menus,
  });

  /** Shows `next`: asks for it, unless it is on screen already (the host says it again when the tab shows again). */
  function show(/** @type {typeof selection} */ next) {
    const same = !!next && !!selection && next.hash === selection.hash && pane.hash === next.hash;
    const moved = same && next?.index !== selection?.index;
    selection = next;
    keep({ selection: next, root: shownRoot });
    if (same) { if (moved && pane.current && !details.classList.contains('empty')) view.renderPane(); return; }
    if (!next) { pane.clear(); view.showNote('empty', t('selectCommit')); return; }
    pane.want(next.hash, next.stash === true);
    // The old commit stays, dimmed, until the answer arrives
    if (pane.current && !details.classList.contains('empty') && !details.classList.contains('loading')) details.classList.add('pending');
    else view.showNote('loading', t('loading'));
  }

  // ---------- Messages from the extension host ----------

  /** A `repos` has arrived. */
  let reposSeen = false;

  window.addEventListener('message', e => {
    const m = e.data;
    // About a repository that is no longer shown
    if (m.root !== undefined && !sameRoot(m.root, shownRoot)) return;
    switch (m.type) {
      case 'repos': showRepo(m.selected); break;
      case 'selection': show(m.selection); break;
      case 'details': view.render(m.details); break;
      case 'fileDiff': view.onFileDiff(m); break;
      case 'look':
        look.apply(m.look);
        // The Changes tab follows a look changed in the graph view
        if (pane.current && pane.tab === 'changes' && details.querySelector('.cbody')) { pane.enterChanges(); view.renderChangesDiff(); }
        break;
      case 'error':
        if (details.classList.contains('pending') || details.classList.contains('loading')) view.showNote('empty', t('detailsFailed'));
        showError(m.message);
        break;
    }
  });

  /**
   * `repos` names the repository to show. Another one than before empties the tab until the graph view selects
   * something there. The first one restores what the page kept, if it is about that repository.
   */
  function showRepo(/** @type {string | undefined} */ root) {
    if (reposSeen && (root === shownRoot || sameRoot(root, shownRoot))) return;
    const switching = reposSeen;
    reposSeen = true;
    shownRoot = root;
    if (switching) {
      menu.hidden = true;
      errorEl.hidden = true;
      show(null);
      return;
    }
    // After a reload: what was shown, at once; the host's `selection` follows and changes nothing when it is the same
    const saved = kept.selection;
    if (saved && typeof saved.hash === 'string' && sameRoot(kept.root, root)) show(saved);
  }

  // ---------- Error line and menu ----------

  /** The error line at the bottom; its ✕ closes it. */
  function showError(/** @type {string} */ message) {
    errorEl.innerHTML = `<span>${esc(message)}</span><button data-eclose title="${t('errorClose')}" aria-label="${t('errorClose')}">✕</button>`;
    errorEl.hidden = false;
  }
  errorEl.addEventListener('click', e => { if (closest(/** @type {HTMLElement} */ (e.target), '[data-eclose]')) errorEl.hidden = true; });

  /**
   * The menu of a file, drawn as in the graph view (the same classes of main.css); only entries that send what the
   * tab may send.
   * @param {MouseEvent} e @param {any[]} all  from media/menus.js: null = separator, {head} = heading, {label, msg | ui}
   */
  function showMenu(e, all) {
    const items = all.filter(it => it && it.msg && allowed.includes(it.msg.type));
    menu.innerHTML = items.map((it, i) => `<div class="mi" data-i="${i}">${esc(it.label)}</div>`).join('');
    menu.hidden = false;
    const { innerWidth: W, innerHeight: H } = window;
    menu.style.left = Math.max(0, Math.min(e.clientX, W - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(e.clientY, H - menu.offsetHeight - 4)) + 'px';
    menu.onclick = ev => {
      const mi = closest(/** @type {HTMLElement} */ (ev.target), '.mi');
      const it = mi ? items[Number(mi.dataset.i)] : null;
      if (it?.msg) post(it.msg);
      menu.hidden = true;
    };
  }
  window.addEventListener('mousedown', e => { if (!menu.contains(/** @type {Node} */ (e.target))) menu.hidden = true; });
  window.addEventListener('blur', () => { menu.hidden = true; });
  window.addEventListener('keydown', e => { if (e.key === 'Escape') menu.hidden = true; });

  view.showNote('empty', t('selectCommit'));
  vscode.postMessage({ type: 'ready' });
})();
