// The list of the refs as a tree of folders (Branches, Remotes, Tags, Stashes): which groups and folders are open, the
// filter, and the HTML of the list. Shared by every page that shows the list, so it does not know where its data come
// from. Runs in the webview (window.BonsaiRefTree) and in the tests; it decides and builds strings, the page puts them
// on screen and talks to the host.
(function (root) {
  /** The groups of the list in their order: title and kind of ref. */
  const GROUPS = /** @type {[string, string][]} */ ([['Branches', 'head'], ['Remotes', 'remote'], ['Tags', 'tag'], ['Stashes', 'stash']]);

  /**
   * Which groups and folders are open, and the refs to show.
   * @param {{ saved?: { collapsed?: string[], expanded?: string[] }, save: (state: { collapsed: string[], expanded: string[] }) => void }} deps
   *   saved is what the view kept of the open and closed groups, save keeps it again
   */
  function createRefState({ saved = {}, save }) {
    /** @type {{ refs: any[], currentBranch?: string, remotes?: string[], providers?: Record<string, string> }} */
    let data = { refs: [] };
    let refFilter = '';
    /** Collapsed top-level groups (branches, remotes, tags, stashes). */
    const collapsed = new Set(saved.collapsed ?? ['Tags']);
    /** Expanded folders, key = path like "Remotes/origin/feat". Folders are closed by default, but for the way to the current branch. */
    const expanded = new Set(saved.expanded ?? []);
    /** The current branch the way to which was last opened; a folder the user closes stays closed until it changes. */
    let openedFor = /** @type {string | undefined} */ (undefined);

    const keep = () => save({ collapsed: [...collapsed], expanded: [...expanded] });

    /** Opens the folders above a branch in the group "Branches" (not the group itself) and keeps the state. */
    function openWayTo(/** @type {string} */ name) {
      const parts = name.split('/').slice(0, -1);
      if (!parts.length) return;
      parts.forEach((_, i) => expanded.add(['Branches', ...parts.slice(0, i + 1)].join('/')));
      keep();
    }

    return {
      get data() { return data; },
      get refFilter() { return refFilter; },

      /** New refs of the repository shown. */
      update(/** @type {{ refs: any[], currentBranch?: string, remotes?: string[], providers?: Record<string, string> }} */ m) {
        data = { refs: m.refs, currentBranch: m.currentBranch, remotes: m.remotes, providers: m.providers };
        // As in Fork: the way to the current branch opens with the first packet of a repository and on every switch
        if (data.currentBranch && data.currentBranch !== openedFor) openWayTo(data.currentBranch);
        openedFor = data.currentBranch;
      },

      /** Another repository is shown: its refs are not there yet, and the way to its current branch opens again. */
      forget() {
        data = { refs: [] };
        openedFor = undefined;
      },

      /** Refs of one kind, narrowed by the filter above the list. */
      refsOfKind(/** @type {string} */ kind) {
        const all = data.refs.filter(r => r.kind === kind);
        return refFilter ? all.filter(r => r.name.toLowerCase().includes(refFilter)) : all;
      },

      setRefFilter(/** @type {string} */ text) {
        refFilter = text.trim().toLowerCase();
      },

      /** A group (Branches …) or a folder of the tree is open; while filtering everything is. */
      groupOpen(/** @type {string} */ title) {
        return !!refFilter || !collapsed.has(title);
      },
      folderOpen(/** @type {string} */ key) {
        return !!refFilter || expanded.has(key);
      },

      /** Opens what is in the way of a ref: its group and the folders above it. */
      reveal(/** @type {string} */ group, /** @type {string} */ name) {
        collapsed.delete(group);
        const parts = name.split('/').slice(0, -1);
        parts.forEach((_, i) => expanded.add([group, ...parts.slice(0, i + 1)].join('/')));
        keep();
      },

      /** A group title or folder was clicked; the view keeps the state. Nothing happens while filtering. */
      toggle(/** @type {'group' | 'folder'} */ kind, /** @type {string} */ key) {
        if (refFilter) return false;
        const set = kind === 'folder' ? expanded : collapsed;
        if (set.has(key)) set.delete(key); else set.add(key);
        keep();
        return true;
      },
    };
  }

  /**
   * Builds nested folders from "origin/feat/fe-13".
   * @param {any[]} refs
   */
  function buildTree(refs) {
    const root = { folders: new Map(), items: /** @type {any[]} */ ([]) };
    for (const r of refs) {
      // Stash: "On main: msg" → "msg" (label from the host, full text in the tooltip)
      const parts = r.kind === 'stash' ? [r.label] : r.name.split('/');
      let node = root;
      for (const p of parts.slice(0, -1)) {
        if (!node.folders.has(p)) node.folders.set(p, { folders: new Map(), items: [] });
        node = node.folders.get(p);
      }
      node.items.push({ ref: r, label: parts[parts.length - 1] });
    }
    return root;
  }

  /**
   * The HTML of the list and what its entries mean.
   * @param {{
   *   t: (key: string, ...args: any[]) => string,
   *   ICONS: Record<string, string>,
   *   PROVIDERS: Record<string, string>,
   *   esc: (s: string) => string,
   *   localBranchName: (name: string, remotes?: string[]) => string,
   *   state: ReturnType<typeof createRefState>,
   * }} deps  translations, the icons (media/icons.js), escaping (media/diffhtml.js), the local name of a remote branch
   *   (media/menus.js) and the state the list is drawn from
   */
  function createRefTree({ t, ICONS, PROVIDERS, esc, localBranchName, state }) {
    /** The icon of a kind of ref; the current branch has a tick. */
    const icon = (/** @type {string} */ kind, /** @type {boolean} */ cur) =>
      cur && kind === 'head' ? '✓' : (/** @type {Record<string, string>} */ ({ head: ICONS.branch, remote: ICONS.remote, tag: ICONS.tag, stash: ICONS.stash }))[kind] ?? '';

    /** The mark of the service a remote branch lives on, if its host is a known one. */
    function providerIcon(/** @type {any} */ r) {
      if (r.kind !== 'remote') return undefined;
      const providers = state.data.providers ?? {};
      const remote = Object.keys(providers).find(n => r.name.startsWith(`${n}/`));
      return remote === undefined ? undefined : PROVIDERS[providers[remote]];
    }
    /** A local branch whose remote branch was deleted (its upstream points at nothing) is marked as such. */
    const refIcon = (/** @type {any} */ r, /** @type {boolean} */ cur) =>
      r.gone ? `<span class="gone" title="${esc(t('goneTip', r.upstream))}">${icon(r.kind, cur)}${ICONS.goneTri}</span>` : providerIcon(r) ?? icon(r.kind, cur);

    /** Branches can be dragged onto each other; tags and stashes cannot. */
    const draggable = (/** @type {string} */ kind) => (kind === 'head' || kind === 'remote' ? 'draggable="true"' : '');

    /** @param {any} node @param {string} pathKey @param {number} depth @param {{ kind?: string, name?: string } | null} selectedRef */
    function renderNode(node, pathKey, depth, selectedRef) {
      const pad = (/** @type {number} */ d) => `style-pad="${d}"`;
      let html = '';
      for (const [name, child] of [...node.folders.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const key = `${pathKey}/${name}`;
        const open = state.folderOpen(key);
        html += `<li class="folder ${open ? '' : 'collapsed'}"><div class="frow" data-key="${esc(key)}" ${pad(depth)}><span class="twisty">${ICONS.chevDown}</span><span class="ico"><span class="fi-closed">${ICONS.folder}</span><span class="fi-open">${ICONS.folderOpen}</span></span><span class="name">${esc(name)}</span></div><ul>${renderNode(child, key, depth + 1, selectedRef)}</ul></li>`;
      }
      for (const { ref: r, label } of node.items) {
        const cur = r.kind === 'head' && r.name === state.data.currentBranch;
        const track = r.kind === 'head'
          ? `${r.ahead ? `<span class="ab" title="${t('aheadTip', r.ahead)}">${r.ahead}${ICONS.up}</span>` : ''}${r.behind ? `<span class="ab" title="${t('behindTip', r.behind)}">${r.behind}${ICONS.down}</span>` : ''}`
          : '';
        const tip = r.kind === 'stash' ? `stash@{${r.index}}: ${r.name}` : r.name + (r.upstream ? ' → ' + r.upstream : '');
        html += `<li class="ref ${cur ? 'current' : ''} ${r.kind === selectedRef?.kind && r.name === selectedRef?.name ? 'sel' : ''}" data-hash="${r.hash}" data-name="${esc(r.name)}" data-kind="${r.kind}" data-index="${r.index ?? ''}" title="${esc(tip)}" ${draggable(r.kind)} ${pad(depth)}>
        <span class="ico">${refIcon(r, cur)}</span><span class="name">${esc(label)}</span>${track}</li>`;
      }
      return html;
    }

    /** The groups with their trees; while filtering only those with a match. `selectedRef` is the ref marked. */
    function renderGroups(/** @type {{ kind?: string, name?: string } | null} */ selectedRef) {
      return GROUPS.map(([title, kind]) => {
        const refs = state.refsOfKind(kind);
        if (state.refFilter && !refs.length) return '';
        const open = state.groupOpen(title);
        return `<div class="group ${open ? '' : 'collapsed'}"><div class="gtitle" data-key="${title}"><span class="chev">${ICONS.chevDown}</span>${title}</div>
        <ul>${renderNode(buildTree(refs), title, 1, selectedRef)}</ul></div>`;
      }).join('') || `<div class="none">${t('noMatches')}</div>`;
    }

    /** Indentation via CSSOM (CSP does not allow inline styles in the HTML string), for the list put into `el`. */
    function indent(/** @type {Element} */ el) {
      el.querySelectorAll('[style-pad]').forEach(e => {
        /** @type {HTMLElement} */ (e).style.paddingLeft = (18 + Number(e.getAttribute('style-pad')) * 10) + 'px';
      });
    }

    /**
     * What a double click on an entry asks the host for: a branch is checked out, a remote branch through a tracking
     * branch (Git creates it via DWIM), a stash is applied; a tag does nothing.
     * @param {{ kind?: string, name?: string, hash?: string, index?: string }} ds the dataset of the entry
     */
    function dblclickMessage({ kind, name, hash, index }) {
      if (kind === 'head') return { type: 'checkout', ref: name };
      if (kind === 'remote') return { type: 'checkout', ref: localBranchName(name ?? '', state.data.remotes) };
      if (kind === 'stash') return { type: 'stashAction', action: 'apply', index: Number(index), name, hash };
      return undefined;
    }

    /**
     * What the context menu of an entry is built from (`ref` in media/menus.js).
     * @param {{ kind?: string, name?: string, hash?: string, index?: string }} ds the dataset of the entry
     */
    function menuArgs({ kind, name, hash, index }) {
      const info = state.data.refs.find(r => r.kind === kind && r.name === name);
      return { ...info, kind, name, hash, index: Number(index), currentBranch: state.data.currentBranch, remotes: state.data.remotes };
    }

    return { icon, providerIcon, refIcon, draggable, buildTree, renderNode, renderGroups, indent, dblclickMessage, menuArgs };
  }

  const api = { createRefState, createRefTree, buildTree, GROUPS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BonsaiRefTree = api;
})(typeof window !== 'undefined' ? window : globalThis);
