// @ts-check
// The view of the refs in the Activity Bar (src/refsView.ts): the tree of the sidebar of the graph view, from the same
// module (media/reftree.js), fed by `refsData`. A click asks the host to show the ref in the graph view (`reveal`), a
// double click and the context menu send what the sidebar sends. A list of the refs may send only some types
// (REFS_TO_HOST_TYPES in src/protocol.ts, given by the page as `allowed`): its menus leave out every other entry, such
// as Push…, which opens a window of the graph view. Questions and dialogs show in the graph view.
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

  const { createRefState, createRefTree } = /** @type {any} */ (window).BonsaiRefTree;
  const { ICONS, PROVIDERS } = /** @type {any} */ (window).BonsaiIcons;
  const { esc } = /** @type {any} */ (window).BonsaiDiffHtml;
  const { createMenus, localBranchName } = /** @type {any} */ (window).BonsaiMenus;

  const json = (/** @type {string} */ id) => JSON.parse(document.getElementById(id)?.textContent ?? 'null');
  /** Translations come from the host (German or English, depending on the VS Code language). */
  const L = json('i18n') ?? {};
  const t = (/** @type {string} */ k, /** @type {any[]} */ ...a) => String(L[k] ?? k).replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)] ?? ''));
  /** What a list of the refs may send (REFS_TO_HOST_TYPES). */
  const allowed = /** @type {string[]} */ (json('allowed') ?? []);
  const menus = createMenus(t);

  // The view keeps its filter and its open groups and folders (vscode.getState), apart from the graph view
  const keep = (/** @type {any} */ st) => vscode.setState({ ...(vscode.getState() ?? {}), ...st });
  const kept = vscode.getState() ?? {};
  const state = createRefState({ saved: kept, save: keep });
  const refTree = createRefTree({ t, ICONS, PROVIDERS, esc, localBranchName, state });

  const $ = (/** @type {string} */ s) => /** @type {HTMLElement} */ (document.querySelector(s));
  const refsEl = $('#refs'), menu = $('#menu'), errorEl = $('#error'), countEl = $('#changes-count');
  const filterEl = /** @type {HTMLInputElement} */ ($('#ref-filter'));
  /** @param {HTMLElement} el @param {string} sel */
  const closest = (el, sel) => /** @type {HTMLElement | null} */ (el.closest(sel));

  /** Whether the refs of the repository shown have come; until then the tree stays empty. */
  let dataSeen = false;
  let changeCount = 0;
  /** The ref marked; the tree is built anew with every packet. */
  /** @type {{ kind?: string, name?: string } | null} */
  let selectedRef = null;
  /** A branch just created, until the refs with it have come. */
  /** @type {string | null} */
  let newBranch = null;
  let reposSeen = false;

  /** `repos` names the repository to show; another one than before empties the view until its refs come. */
  function showRepo(/** @type {string | undefined} */ root) {
    if (reposSeen && (root === shownRoot || sameRoot(root, shownRoot))) return;
    const switching = reposSeen;
    reposSeen = true;
    shownRoot = root;
    if (!switching) return;
    state.forget();
    dataSeen = false;
    changeCount = 0;
    selectedRef = null;
    newBranch = null;
    menu.hidden = true;
    errorEl.hidden = true;
    render();
  }

  // ---------- Messages from the extension host ----------

  window.addEventListener('message', e => {
    const m = e.data;
    // About a repository that is no longer shown
    if (m.root !== undefined && !sameRoot(m.root, shownRoot)) return;
    switch (m.type) {
      case 'repos': showRepo(m.selected); break;
      case 'refsData':
        state.update(m);
        changeCount = m.changeCount ?? 0;
        dataSeen = true;
        errorEl.hidden = true;
        render();
        showNewBranch();
        break;
      case 'branchCreated': newBranch = m.name; showNewBranch(); break;
      case 'error': showError(m.message); break;
    }
  });

  // ---------- Tree ----------

  function render() {
    refsEl.innerHTML = dataSeen ? refTree.renderGroups(selectedRef) : '';
    refTree.indent(refsEl);
    countEl.textContent = changeCount ? String(changeCount) : '';
  }

  /** Opens the way to the new branch and marks it, once it is in the refs. */
  function showNewBranch() {
    if (!newBranch || !state.data.refs.some((/** @type {any} */ r) => r.kind === 'head' && r.name === newBranch)) return;
    state.reveal('Branches', newBranch);
    selectedRef = { kind: 'head', name: newBranch };
    newBranch = null;
    render();
    refsEl.querySelector('.ref.sel')?.scrollIntoView({ block: 'nearest' });
  }

  /** The error line at the bottom; its ✕ closes it. */
  function showError(/** @type {string} */ message) {
    errorEl.innerHTML = `<span>${esc(message)}</span><button data-eclose title="${t('errorClose')}" aria-label="${t('errorClose')}">✕</button>`;
    errorEl.hidden = false;
  }
  errorEl.addEventListener('click', e => { if (closest(/** @type {HTMLElement} */ (e.target), '[data-eclose]')) errorEl.hidden = true; });

  document.querySelectorAll('[data-icon]').forEach(el => {
    el.innerHTML = ICONS[/** @type {HTMLElement} */ (el).dataset.icon ?? ''] ?? '';
  });

  // Local Changes and Commits: the graph view shows them
  $('#nav').addEventListener('click', e => {
    const n = closest(/** @type {HTMLElement} */ (e.target), '.nav-item');
    if (n) vscode.postMessage({ type: 'reveal', target: { kind: 'view', view: n.dataset.view === 'changes' ? 'changes' : 'graph' } });
  });

  filterEl.addEventListener('input', () => { state.setRefFilter(filterEl.value); keep({ refFilter: filterEl.value }); render(); });

  refsEl.addEventListener('click', e => {
    const el = /** @type {HTMLElement} */ (e.target);
    const toggle = closest(el, '.gtitle, .frow');
    if (toggle) {
      // everything is expanded while filtering
      if (state.toggle(toggle.classList.contains('frow') ? 'folder' : 'group', toggle.dataset.key ?? '')) toggle.parentElement?.classList.toggle('collapsed');
      return;
    }
    const li = closest(el, '.ref');
    // The second click of a double click shows nothing new
    if (!li || e.detail > 1) return;
    refsEl.querySelectorAll('.ref.sel').forEach(x => x.classList.remove('sel'));
    li.classList.add('sel');
    const { kind, name, hash } = li.dataset;
    selectedRef = { kind, name };
    vscode.postMessage({ type: 'reveal', target: { kind: 'ref', refKind: kind, name, hash } });
  });

  // Dropping a branch on another one is done in the graph; here a drag would start and lead nowhere
  refsEl.addEventListener('dragstart', e => e.preventDefault());

  refsEl.addEventListener('dblclick', e => {
    const li = closest(/** @type {HTMLElement} */ (e.target), '.ref');
    const msg = li && refTree.dblclickMessage(li.dataset);
    if (msg) vscode.postMessage(msg);
  });

  refsEl.addEventListener('contextmenu', e => {
    const li = closest(/** @type {HTMLElement} */ (e.target), '.ref');
    if (!li) return;
    e.preventDefault();
    showMenu(e, menus.ref(refTree.menuArgs(li.dataset)));
  });

  // ---------- Context menu ----------

  /**
   * The entries a list of the refs can carry out: those that send an allowed message; one that opens a window of the
   * graph view (`ui`) or sends anything else is left out, and so is a separator that no longer separates anything.
   * @param {any[]} items  from media/menus.js: null = separator, {head} = heading, {label, msg | ui}
   */
  function usable(items) {
    const out = [];
    for (const it of items) {
      if (!it ? out.length && out[out.length - 1] : 'head' in it || (it.msg && allowed.includes(it.msg.type))) out.push(it);
    }
    while (out.length && !out[out.length - 1]) out.pop();
    return out;
  }

  /** The menu, drawn as in the graph view (the same classes of main.css). @param {MouseEvent} e @param {any[]} all */
  function showMenu(e, all) {
    const items = usable(all);
    menu.innerHTML = items.map((it, i) => !it ? '<div class="msep"></div>'
      : 'head' in it ? `<div class="mhead">${esc(it.head)}</div>`
      : `<div class="mi" data-i="${i}">${esc(it.label)}</div>`).join('');
    menu.hidden = false;
    const { innerWidth: W, innerHeight: H } = window;
    menu.style.left = Math.max(0, Math.min(e.clientX, W - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(e.clientY, H - menu.offsetHeight - 4)) + 'px';
    menu.onclick = ev => {
      const mi = closest(/** @type {HTMLElement} */ (ev.target), '.mi');
      const it = mi ? items[Number(mi.dataset.i)] : null;
      if (it?.msg) vscode.postMessage(it.msg);
      menu.hidden = true;
    };
  }
  window.addEventListener('mousedown', e => { if (!menu.contains(/** @type {Node} */ (e.target))) menu.hidden = true; });
  window.addEventListener('blur', () => { menu.hidden = true; });
  window.addEventListener('keydown', e => { if (e.key === 'Escape') menu.hidden = true; });

  // ---------- After a reload ----------

  if (typeof kept.refFilter === 'string' && kept.refFilter) { filterEl.value = kept.refFilter; state.setRefFilter(kept.refFilter); }
  render();
  vscode.postMessage({ type: 'ready' });
})();
