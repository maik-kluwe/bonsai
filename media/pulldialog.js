// The pull dialog as in Fork: a remote and one of its branches, where to, "Rebase instead of merge" and "Stash and reapply
// local changes". Unlike Fork's, it knows what the host found out locally (the remote branches as the last fetch left them,
// nothing is fetched to open it) and says what the boxes will do. It never ticks a box on its own: it starts with what the
// user ticked the last time. It is the question of the host (`ask`, kind `pull`) and answers it: with the pull, or with
// another remote or branch, which the host looks at anew and asks again; until that is in, Pull waits. A window that closes
// without that answers with nothing, which cancels it. Runs in the webview (window.BonsaiPullDialog) and in the tests.
(function (root) {
  /**
   * What the host asks with.
   * @typedef {{
   *   into: string, remotes: { name: string, branches: string[] }[], remote: string, branch?: string, gone?: string,
   *   behind?: number, changes?: number, overwritten?: string[], reapplyConflicts?: string[],
   *   rebase: boolean, last?: { rebase: boolean, stash: boolean }, failed?: true,
   * }} PullInfo
   *   remotes are the remotes with the names of their branches (without the remote's name: the host splits them, since a
   *   remote may be called up/stream); remote and branch are the choice the answer is about, branch absent when there is
   *   none (no upstream, or gone: the upstream that was deleted on the server).
   *   behind, changes, overwritten and reapplyConflicts are what the pull would meet, present when a branch is chosen:
   *   changes counts files with tracked local changes; overwritten are those that the incoming commits touch, too;
   *   reapplyConflicts are the files where the changes would conflict once stashed and reapplied (absent: not known);
   *   rebase is what the Git settings say, last what the user ticked the last time (absent: never); failed says that
   *   the remote and branch chosen could not be read
   */

  /**
   * Git refuses a merge when local changes lie in files the merge touches, and a rebase when there are any at all.
   * @param {{ behind?: number, changes?: number, overwritten?: string[] }} info
   * @param {boolean} rebase
   */
  function needsStash(info, rebase) {
    return (info.behind ?? 0) > 0 && (rebase ? (info.changes ?? 0) > 0 : (info.overwritten ?? []).length > 0);
  }

  /** A few file names, then a count: the dialog is not the place for a list of hundreds. */
  function fileList(/** @type {string[]} */ files, max = 4) {
    return files.length > max ? `${files.slice(0, max).join(', ')} +${files.length - max}` : files.join(', ');
  }

  /**
   * @param {{ t: (key: string, ...args: any[]) => string, esc: (s: string) => string, post: (m: any) => void }} deps
   *   t translates a text key; esc escapes for HTML; post sends a message to the host
   */
  function createPullDialog({ t, esc, post }) {
    /** @type {PullInfo | null} */
    let info = null;
    let remote = '';
    /** The chosen branch on `remote`; empty: none. */
    let branch = '';
    /** The id of the question the open dialog answers. */
    let id = 0;
    /** The host has not asked again since the last choice was sent. */
    let loading = false;
    /** Reading the last choice failed: there is nothing to pull until another one is made. */
    let failed = false;
    let rebase = false;
    let stash = false;

    return {
      get isOpen() { return info !== null; },
      get options() { return { rebase, stash }; },
      get choice() { return { remote, branch }; },
      get canPull() { return info !== null && !loading && !failed && branch !== '' && info.behind !== undefined; },

      open(/** @type {number} */ questionId, /** @type {PullInfo} */ pullInfo) {
        id = questionId;
        info = pullInfo;
        remote = pullInfo.remote;
        branch = pullInfo.branch ?? '';
        loading = false;
        failed = !!pullInfo.failed;
        rebase = pullInfo.last?.rebase ?? pullInfo.rebase;
        stash = pullInfo.last?.stash ?? false;
      },

      /** Closes the dialog; while the question is open it is cancelled. */
      close() {
        if (info) post({ type: 'answer', id });
        info = null;
      },

      setOption(/** @type {'rebase' | 'stash'} */ name, /** @type {boolean} */ on) {
        if (name === 'rebase') rebase = on; else stash = on;
      },

      /**
       * The user picked another remote or branch: the host looks again. Another remote keeps a branch only when it has
       * one of the name of the branch pulled into. While the host is still reading the one before, the choice waits for
       * its question: there is none to answer until then.
       */
      choose(/** @type {'remote' | 'branch'} */ field, /** @type {string} */ value) {
        if (!info) return;
        if (field === 'remote') {
          remote = value;
          const there = info.remotes.find(r => r.name === value)?.branches ?? [];
          branch = there.includes(info.into) ? info.into : '';
        } else {
          branch = value;
        }
        failed = false;
        if (!loading) this.sendChoice();
        loading = true;
      },

      /** Answers the open question with the remote and branch as they stand. */
      sendChoice() {
        post({ type: 'answer', id, value: { choose: branch ? { remote, branch } : { remote } } });
      },

      /**
       * The host asks again (`update`), having read the choice. True when the dialog changed. Without an open dialog
       * the question is answered with nothing, so that the host stops waiting for it. If the user has chosen something else
       * meanwhile, this is the question to answer with that, and the dialog goes on waiting.
       * @param {number} questionId
       * @param {PullInfo} next
       */
      receive(questionId, next) {
        if (!info) { post({ type: 'answer', id: questionId }); return false; }
        id = questionId;
        if (next.remote !== remote || (next.branch ?? '') !== branch) { this.sendChoice(); return false; }
        loading = false;
        failed = !!next.failed;
        // The branch pulled into stays the one the dialog was opened for: Pull refuses when another is checked out by then
        info = { ...next, into: info.into };
        return true;
      },

      /** What to say under the boxes: { kind: 'warn' | 'info', text }, or null when there is nothing to add. */
      hint() {
        if (!info || loading || failed) return null;
        if (!branch) return info.gone ? { kind: 'warn', text: t('errUpstreamGone', info.gone) } : null;
        if (info.behind === undefined) return null;
        if (info.behind === 0) return { kind: 'info', text: t('pullUpToDate') };
        if (needsStash(info, rebase) && !stash) {
          return { kind: 'warn', text: rebase ? t('pullBlockedRebase') : t('pullBlockedMerge', fileList(info.overwritten ?? [])) };
        }
        if (stash && (info.changes ?? 0) > 0 && info.reapplyConflicts) {
          return info.reapplyConflicts.length
            ? { kind: 'warn', text: t('pullReapplyConflicts', fileList(info.reapplyConflicts)) }
            : { kind: 'info', text: t('pullReapplyClean') };
        }
        return null;
      },

      /**
       * Answers with the pull: where from, and the boxes as they are, which the host keeps for next time; false when there
       * is nothing to pull yet. The host fetches the remote first.
       */
      pull() {
        if (!info || !this.canPull) return false;
        post({ type: 'answer', id, value: { pull: { remote, branch, rebase, stash } } });
        info = null;
        return true;
      },

      html() {
        if (!info) return '';
        const check = (/** @type {string} */ name, /** @type {boolean} */ on, /** @type {string} */ text) =>
          `<label class="pcheck"><input type="checkbox" data-pullopt="${name}"${on ? ' checked' : ''}><span>${esc(text)}</span></label>`;
        const option = (/** @type {string} */ value, /** @type {string} */ label, /** @type {boolean} */ on) =>
          `<option value="${esc(value)}"${on ? ' selected' : ''}>${esc(label)}</option>`;
        const branches = info.remotes.find(r => r.name === remote)?.branches ?? [];
        const hint = this.hint();
        const behind = info.behind ?? 0;
        const note = loading ? t('loading')
          : branch && !failed && behind > 0 ? t(behind === 1 ? 'pullBehindOne' : 'pullBehind', behind) : '';
        return `<div class="sdlg">
      <div class="mhead"><b>Pull</b><span class="grow"></span><button data-pullact="close" title="${t('cancel')}">✕</button></div>
      <div class="shint">${t('pullHint')}</div>
      <div class="pform">
        <label for="pullremote">${t('pullRemote')}</label><select id="pullremote">${info.remotes.map(r => option(r.name, r.name, r.name === remote)).join('')}</select>
        <label for="pullbranch">${t('pullBranch')}</label><select id="pullbranch">${branch ? '' : option('', '', true)}${branches.map(b => option(b, `${remote}/${b}`, b === branch)).join('')}</select>
        ${note ? `<span></span><span class="pnote">${esc(note)}</span>` : ''}
        <span>${t('pullInto')}</span><span><b>${esc(info.into)}</b></span>
        <span></span><div class="pchecks">${check('rebase', rebase, t('pullRebase'))}${check('stash', stash, t('pullStash'))}</div>
      </div>
      <div class="phint${hint ? ' ' + hint.kind : ''}"${hint ? '' : ' hidden'}>${hint ? esc(hint.text) : ''}</div>
      <div class="mfoot"><span class="grow"></span>
        <button class="primary" data-pullact="pull"${this.canPull ? '' : ' disabled'}>Pull</button><button data-pullact="close">${t('cancel')}</button></div>
    </div>`;
      },
    };
  }

  const api = { createPullDialog, needsStash, fileList };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BonsaiPullDialog = api;
})(typeof window !== 'undefined' ? window : globalThis);
