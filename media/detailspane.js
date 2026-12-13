// The details pane of a commit or stash as HTML, and what a click in it does: the tab row, the Commit tab (message,
// author, parents, files with expandable diffs), the Changes tab (file list beside the diff with its toolbar), the
// context menu of a file. One module for the pane under the list of the graph view (media/main.js) and for the details
// tab (media/detailsview.js); its state is media/details.js. Runs in the webview (window.BonsaiDetailsPane) and in the
// tests; the page passes in what differs: the buttons at the right of the tab row, what a parent link does, how a menu
// shows, the avatar.
(function (root) {
  /** A date and time as the details show it, in the language of VS Code. */
  function formatDate(/** @type {number} */ s, /** @type {string} */ lang) {
    const d = new Date(s * 1000);
    return d.toLocaleDateString(lang, { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' +
      d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
  }

  /**
   * @param {{
   *   el: HTMLElement, t: (key: string, ...args: any[]) => string, esc: (s: string) => string, ICONS: Record<string, string>,
   *   pane: any, look: any, diffBody: (m: any, hunkBtns: string, pickLines: any, look: any) => string,
   *   avatar: (name: string, email: string) => string, fmtDate: (s: number) => string, stashIndex: (hash: string) => number | undefined,
   *   tools: () => string, onTool: (target: HTMLElement) => boolean, onTab: () => void, layout: () => void,
   *   onParent: (hash: string) => void, post: (m: any) => void, showMenu: (e: MouseEvent, items: any[]) => void, menus: any,
   * }} deps
   *   el is the pane; pane its state (media/details.js), look the diff toolbar's (media/look.js). stashIndex is the place
   *   of a stash in the list (undefined: no stash). tools is the HTML at the right of the tab row, onTool handles a click
   *   on it (true: handled). onTab runs before another tab opens, layout after the pane was drawn anew. onParent: a
   *   click on a parent commit.
   */
  function createDetailsPane(deps) {
    const { el, t, esc, ICONS, pane, look, diffBody } = deps;
    /** @param {HTMLElement} x @param {string} sel */
    const closest = (x, sel) => /** @type {HTMLElement | null} */ (x.closest(sel));

    /** Buttons of the diff toolbar; iws adds ignoring whitespace. Their tips are `data-tip` (main.css), not a title, which drops onto the first hunk. */
    function lookButtons(/** @type {boolean} */ iws) {
      const btn = (/** @type {string} */ id, /** @type {string} */ icon, /** @type {string} */ tip, /** @type {boolean} */ on, /** @type {boolean} */ off = false) =>
        `<button data-look="${id}" class="lk${on ? ' on' : ''}" data-tip="${t(tip)}" aria-label="${t(tip)}" ${off ? 'disabled' : ''}>${ICONS[icon]}</button>`;
      return btn('ws', 'wsShow', 'diffShowWs', look.value.ws) + btn('eol', 'eol', 'diffShowEol', look.value.eol) + btn('wrap', 'wrap', 'diffWrap', look.value.wrap)
        + (iws ? btn('iws', 'iws', 'diffIgnoreWs', look.value.iws) : '')
        + btn('lessCtx', 'ctxLess', 'diffLessCtx', false, look.value.ctx === 0)
        + btn('moreCtx', 'ctxMore', 'diffMoreCtx', false, look.value.ctx === null)
        + btn('allCtx', 'ctxAll', 'diffAllCtx', look.value.ctx === null);
    }

    /** The tab row. Without a commit (`note` given) the tabs are off and say why; the page's buttons sit on the right. */
    function tabs(/** @type {string | undefined} */ note) {
      const tab = (/** @type {string} */ id, /** @type {string} */ label) =>
        `<button data-tab="${id}" class="${note === undefined && pane.tab === id ? 'active' : ''}"${note === undefined ? '' : ' disabled'}>${label}</button>`;
      // The note stays on one line and is cut where the pane is narrow: the tooltip has all of it
      return `<div class="dtabs">${tab('commit', t('tabCommit'))}${tab('changes', t('tabChanges'))}<span class="dnote"${note ? ` title="${esc(note)}"` : ''}>${note === undefined ? '' : esc(note)}</span><span class="grow"></span>`
        + `${deps.tools()}</div>`;
    }

    /** The pane shows no commit: only the tab row, with a short note. `kind` is the state class, 'empty' or 'loading'. */
    function showNote(/** @type {string} */ kind, /** @type {string} */ note) {
      el.className = kind;
      el.innerHTML = tabs(note);
      deps.layout();
    }

    /** The host's answer to `details`; false when it is not the one asked for last. */
    function render(/** @type {any} */ d) {
      if (!pane.show(d, deps.stashIndex(d.hash) !== undefined)) return false;
      el.className = '';
      renderPane();
      deps.layout();
      return true;
    }

    function renderPane() {
      const d = pane.current;
      const head = tabs(undefined);
      const title = `<div class="ftitle">${d.files.length === 1 ? t('oneFile') : t('nFiles', d.files.length)}${d.parents.length > 1 && !d.isStash ? t('vsFirstParent') : ''}</div>`;
      if (pane.tab === 'changes') {
        el.innerHTML = `${head}<div class="dpane"><div class="files flist">${title}<ul></ul></div><div class="cdiff"><div class="ctool"></div><div class="cbody"></div></div></div>`;
        pane.enterChanges();
        renderChangesList();
        renderChangesDiff();
        return;
      }
      const index = d.isStash ? deps.stashIndex(d.hash) : undefined;
      const parents = d.parents.map((/** @type {string} */ p) => `<a class="hashlink" data-hash="${p}">${p.slice(0, 7)}</a>`).join(', ') || '–';
      el.innerHTML = `${head}<div class="dpane">
      <div class="meta">
        ${index !== undefined ? `<div class="kind">Stash · stash@{${index}}</div>` : ''}
        <div class="subject-l">${esc(d.subject)}</div>
        ${d.body ? `<pre class="body">${esc(d.body)}</pre>` : ''}
        <table>
          <tr><th>${t('author')}</th><td>${deps.avatar(d.author, d.email)}${esc(d.author)} &lt;${esc(d.email)}&gt;</td></tr>
          <tr><th>${t('authorDate')}</th><td>${deps.fmtDate(d.date)}</td></tr>
          ${d.committer !== d.author ? `<tr><th>${t('committer')}</th><td>${esc(d.committer)} · ${deps.fmtDate(d.committerDate)}</td></tr>` : ''}
          <tr><th>SHA</th><td><a class="hashlink copy" data-hash="${d.hash}" title="${t('copy')}: ${d.hash}">${d.hash.slice(0, 10)}${ICONS.copy}</a></td></tr>
          <tr><th>${t('parents')}</th><td>${parents}</td></tr>
        </table>
      </div>
      <div class="files wide">${title}<ul></ul></div></div>`;
      renderFiles();
    }

    /** What shows a file's diff: the table of hunks, or a note while it loads, for a pure rename and so on. */
    function fileDiffHtml(/** @type {any} */ f, /** @type {Map<string, any>} */ diffs = pane.inlineDiffs, /** @type {any} */ lk = null) {
      const d = diffs.get(f.path);
      if (!d) return `<div class="dmsg">${t('loading')}</div>`;
      if (!d.binary && !d.hunks.length && f.oldPath) return `<div class="dmsg">${esc(t('renamedOnly', f.oldPath, f.path))}</div>`;
      return diffBody(d, '', null, lk);
    }

    /** Changes tab: the file list, the shown file marked. */
    function renderChangesList() {
      const ul = el.querySelector('.files ul');
      if (!ul || !pane.current) return;
      ul.innerHTML = pane.current.files.map((/** @type {any} */ f, /** @type {number} */ i) => fileLi(f, i, f.path === pane.changesPath ? 'active' : '')).join('');
    }

    /** Changes tab: the diff of the marked file. */
    function renderChangesDiff() {
      const box = el.querySelector('.cbody');
      const tool = el.querySelector('.ctool');
      if (!box || !tool || !pane.current) return;
      const f = pane.current.files.find((/** @type {any} */ f) => f.path === pane.changesPath);
      tool.innerHTML = `<span class="cname">${f ? esc(f.path) : ''}</span><span class="grow"></span>${lookButtons(true)}`;
      box.classList.toggle('wrap', look.value.wrap);
      box.innerHTML = f ? fileDiffHtml(f, pane.changeDiffs, look.value) : `<div class="dmsg">${t('selectFile')}</div>`;
    }

    /** File list of the Commit tab with an expandable inline diff under each file. */
    function renderFiles() {
      const ul = el.querySelector('.files ul');
      if (!ul || !pane.current) return;
      const scroll = el.querySelector('.files')?.scrollTop ?? 0;
      ul.innerHTML = pane.current.files.map((/** @type {any} */ f, /** @type {number} */ i) => {
        const open = pane.openFiles.has(f.path);
        const body = !open ? '' : `<li class="inline-diff">${fileDiffHtml(f)}</li>`;
        return fileLi(f, i, `expandable ${open ? 'open' : ''}`) + body;
      }).join('');
      const files = el.querySelector('.files');
      if (files) files.scrollTop = scroll;
    }

    /** One file of a list; Local Changes draws its lists with it too. @param {any} f @param {number} i @param {string} cls */
    function fileLi(f, i, cls) {
      const dir = f.path.split('/').slice(0, -1).join('/');
      return `<li class="file ${cls}" data-i="${i}" title="${esc(f.oldPath ? f.oldPath + ' → ' + f.path : f.path)}">
      ${cls.includes('expandable') ? `<span class="twisty">${ICONS.chevDown}</span>` : ''}<span class="st st-${f.conflict ? 'X' : f.status}">${f.status}</span><span class="fname">${esc(f.path.split('/').pop())}</span><span class="fdir">${esc(dir)}</span></li>`;
    }

    /** The host's answer to `fileDiff`: drawn where it belongs, if that is on screen. */
    function onFileDiff(/** @type {any} */ m) {
      const redraw = pane.onFileDiff(m);
      if (redraw === 'changes') renderChangesDiff();
      else if (redraw === 'files') renderFiles();
    }

    el.addEventListener('click', e => {
      const target = /** @type {HTMLElement} */ (e.target);
      const link = closest(target, '.hashlink');
      if (link) {
        if (link.classList.contains('copy')) deps.post({ type: 'copy', text: link.dataset.hash });
        else deps.onParent(link.dataset.hash ?? '');
        return;
      }
      if (deps.onTool(target)) return;
      const tabBtn = closest(target, '.dtabs button[data-tab]');
      if (tabBtn && pane.current) {
        // A tab asks for its content
        deps.onTab();
        if (pane.setTab(tabBtn.dataset.tab)) { renderPane(); deps.layout(); }
        return;
      }
      const lookBtn = closest(target, '.ctool button');
      if (lookBtn && pane.current) {
        pane.changeLook(lookBtn.dataset.look);
        renderChangesDiff();
        return;
      }
      const li = closest(target, '.file');
      if (!li || !pane.current) return;
      const f = pane.current.files[Number(li.dataset.i)];
      if (pane.tab === 'changes') {
        pane.pickChange(f.path);
        renderChangesList();
        renderChangesDiff();
        return;
      }
      // Expand/collapse the diff under the file; the VS Code diff is available via right-click
      pane.toggleFile(f.path);
      renderFiles();
    });

    el.addEventListener('contextmenu', e => {
      const li = closest(/** @type {HTMLElement} */ (e.target), '.file');
      if (!li || !pane.current) return;
      e.preventDefault();
      deps.showMenu(e, deps.menus.detailFile({ hash: pane.current.hash, parent: pane.current.parents[0], file: pane.current.files[Number(li.dataset.i)] }));
    });

    return { lookButtons, tabs, showNote, render, renderPane, renderChangesDiff, fileLi, onFileDiff };
  }

  const api = { createDetailsPane, formatDate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BonsaiDetailsPane = api;
})(typeof window !== 'undefined' ? window : globalThis);
