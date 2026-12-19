// Which repository a page shows, as the host's `repos` named it: its root path is the name (`RepoStamp` in
// src/window/protocol.ts). The page stamps every message to the host with it, drops what the host says about another one, and
// asks whether a `repos` is the first one or a switch. Runs in the webview (window.BonsaiRepoStamp, loaded by all three
// pages before their own script) and in the tests; src/test/repostamp.test.ts keeps `sameRoot` in step with src/shared/paths.ts.
(function (root) {
  /** Root paths of one repository may differ in spelling: a trailing separator, the case on Windows (`sameRoot` in src/shared/paths.ts). */
  const rootKey = (/** @type {string} */ r) => { const s = r.replace(/[\\/]+$/, ''); return /^[a-z]:|\\/i.test(s) ? s.toLowerCase() : s; };
  const sameRoot = (/** @type {string | undefined} */ a, /** @type {string | undefined} */ b) => a !== undefined && b !== undefined && rootKey(a) === rootKey(b);

  /**
   * @param {{ post: (m: any) => void }} deps  post sends a message to the host
   */
  function createRepoStamp({ post }) {
    /** The repository on screen, as the last `repos` named it; undefined before the first one. */
    let shown = /** @type {string | undefined} */ (undefined);
    /** A `repos` has arrived. */
    let seen = false;
    return {
      get root() { return shown; },
      /** Sends `m` to the host, naming the repository on screen (`root`) so that the host can drop one sent for another. */
      post: (/** @type {any} */ m) => post(shown === undefined ? m : { root: shown, ...m }),
      /** Whether a message from the host is about the repository on screen (or about none). */
      accepts: (/** @type {{ root?: string }} */ m) => m.root === undefined || sameRoot(m.root, shown),
      /**
       * A `repos` names `next` as the repository to show: 'first' for the first one, 'switch' for another repository than
       * before, 'same' when it is the same one again (in another spelling, say). The root on screen changes except on 'same'.
       */
      enter(/** @type {string | undefined} */ next) {
        if (seen && (next === shown || sameRoot(next, shown))) return 'same';
        const switching = seen;
        seen = true;
        shown = next;
        return switching ? 'switch' : 'first';
      },
    };
  }

  const api = { createRepoStamp, sameRoot };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BonsaiRepoStamp = api;
})(typeof window !== 'undefined' ? window : globalThis);
