// @ts-check
// The view of the refs in the Activity Bar (src/views/refsView.ts): the tree of the sidebar of the graph view, from the same
// module (media/reftree.js), fed by `refsData`. A click asks the host to show the ref in the graph view (`reveal`), a
// double click and the context menu send what the sidebar sends. A list of the refs may send only some types
// (REFS_TO_HOST_TYPES in src/window/protocol.ts, given by the page as `allowed`): its menus leave out every other entry, such
// as Push…, which opens a window of the graph view. Questions and dialogs show in the graph view.
(function () {
  const vscodeApi = acquireVsCodeApi();
  /** The repository on screen (media/repostamp.js). */
  const stamp = /** @type {any} */ (window).BonsaiRepoStamp.createRepoStamp({ post: m => vscodeApi.postMessage(m) });
  /** Every message to the host names the repository on screen (`root`), as in media/main.js. */
  const vscode = {
    postMessage: (/** @type {any} */ m) => stamp.post(m),
    getState: () => vscodeApi.getState(),
    setState: (/** @type {any} */ s) => vscodeApi.setState(s),
  };

  const { createRefState, createRefTree } = /** @type {any} */ (window).BonsaiRefTree;
  const { ICONS, PROVIDERS } = /** @type {any} */ (window).BonsaiIcons;
  const { esc } = /** @type {any} */ (window).BonsaiDiffHtml;
  const { createMenus, localBranchName } = /** @type {any} */ (window).BonsaiMenus;
  const { attach: attachMenuKeys } = /** @type {any} */ (window).BonsaiMenuKeys;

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
  const repoBtn = $('#repo-btn'), repoNameEl = $('#repo-name'), noRepoEl = $('#norepo');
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

  /** The open repositories and the one shown, as the last `repos` named them. */
  /** @type {{ root: string, name: string }[]} */
  let repoList = [];
  /** @type {string | undefined} */
  let repoSelected;

  /** The name of the repository shown in the header; with none open, the way to add one replaces the lists. */
  function renderRepoBar() {
    repoNameEl.textContent = repoList.find(r => r.root === repoSelected)?.name ?? t('noRepo');
    const none = repoList.length === 0;
    noRepoEl.hidden = !none;
    for (const el of [$('#nav'), filterEl, refsEl]) el.hidden = none;
  }

  /** `repos` names the repository to show; another one than before empties the view until its refs come. */
  function showRepo(/** @type {string | undefined} */ root) {
    if (stamp.enter(root) !== 'switch') return;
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
    if (!stamp.accepts(m)) return;
    switch (m.type) {
      case 'repos':
        repoList = m.repos;
        repoSelected = m.selected;
        renderRepoBar();
        showRepo(m.selected);
        break;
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
      if (!it ? out.length && out[out.length - 1] : 'head' in it || (it.msg && allowed.includes(it.msg.type))) {
        out.push(it && it.close && !allowed.includes(it.close.type) ? { ...it, close: undefined } : it);
      }
    }
    while (out.length && !out[out.length - 1]) out.pop();
    return out;
  }

  const menuKeys = attachMenuKeys(menu);

  /** The menu, drawn as in the graph view (the same classes of main.css). @param {{ clientX: number, clientY: number }} e  where the menu opens @param {any[]} all @param {boolean} [byKey]  opened with the keyboard: the first entry is marked */
  function showMenu(e, all, byKey = false) {
    const items = usable(all);
    // A list of the repositories marks the one shown (`checked`) and has a ✕ to close one (`close`)
    const marks = items.some(it => it && 'checked' in it);
    menu.classList.toggle('repos', marks);
    menu.innerHTML = items.map((it, i) => !it ? '<div class="msep"></div>'
      : 'head' in it ? `<div class="mhead">${esc(it.head)}</div>`
      : `<div class="mi" data-i="${i}"${it.title ? ` title="${esc(it.title)}"` : ''}>${marks ? `<span class="chk">${it.checked ? '✓' : ''}</span>` : ''}<span class="lbl">${esc(it.label)}</span>`
        + `${it.close ? `<span class="mx" data-x role="button" title="${esc(t('closeRepoTip', it.label))}" aria-label="${esc(t('closeRepoTip', it.label))}">✕</span>` : ''}</div>`).join('');
    menu.hidden = false;
    menuKeys.shown(byKey);
    const { innerWidth: W, innerHeight: H } = window;
    menu.style.left = Math.max(0, Math.min(e.clientX, W - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(e.clientY, H - menu.offsetHeight - 4)) + 'px';
    menu.onclick = ev => {
      const mi = closest(/** @type {HTMLElement} */ (ev.target), '.mi');
      const it = mi ? items[Number(mi.dataset.i)] : null;
      const msg = closest(/** @type {HTMLElement} */ (ev.target), '[data-x]') ? it?.close : it?.msg;
      // The repository shown is not selected again
      if (msg && !(msg.type === 'selectRepo' && it.checked)) vscode.postMessage(msg);
      menu.hidden = true;
    };
  }
  // The menu of the repositories: opens under the button, and the button closes it again (the press closes it first)
  let repoMenuWasOpen = false;
  repoBtn.addEventListener('mousedown', () => { repoMenuWasOpen = !menu.hidden; });
  repoBtn.addEventListener('click', e => {
    if (repoMenuWasOpen) { repoMenuWasOpen = false; return; }
    // Enter or Space on the button while the menu is open (nothing marked in it): closes it
    if (!menu.hidden) { menu.hidden = true; return; }
    const r = repoBtn.getBoundingClientRect();
    showMenu({ clientX: r.left, clientY: r.bottom }, menus.repos({ repos: repoList, selected: repoSelected }), e.detail === 0);
  });
  $('#add-repo').addEventListener('click', () => vscode.postMessage({ type: 'addRepo' }));

  window.addEventListener('mousedown', e => { if (!menu.contains(/** @type {Node} */ (e.target))) menu.hidden = true; });
  window.addEventListener('blur', () => { menu.hidden = true; });
  window.addEventListener('keydown', e => { if (e.key === 'Escape') menu.hidden = true; });

  // ---------- After a reload ----------

  if (typeof kept.refFilter === 'string' && kept.refFilter) { filterEl.value = kept.refFilter; state.setRefFilter(kept.refFilter); }
  render();
  vscode.postMessage({ type: 'ready' });
})();
