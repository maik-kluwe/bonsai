// The windows of the page (stash, push, pull, fetch, conflicts, checkout, questions, merge): each is registered once with
// its element and how it closes, and the registry answers what the page asks of all of them: which one Escape closes,
// what a switch of the repository closes, and whether a click lies inside one. Runs in the webview (window.BonsaiOverlays)
// and in the tests. The state of a window stays in its own module (media/*dialog.js); the registry only knows its element.
(function (root) {
  /**
   * @typedef {object} OverlayOptions
   * @property {HTMLElement} el  the element the window is drawn into; it is `hidden` while the window is closed
   * @property {{ isOpen: boolean, close(): void }} [state]  the state module of the window, if it has one that fits
   * @property {() => boolean} [isOpen]  whether the window is open; default `state.isOpen`
   * @property {() => void} [discard]  settles the window's state when it closes; default `state.close()`
   */

  function createOverlays() {
    /** @type {{ el: HTMLElement, isOpen: () => boolean, close: () => void }[]} */
    const windows = [];

    return {
      /**
       * Registers a window. The order of the calls is the order of Escape: the first window that is open is the one
       * that closes.
       * @param {OverlayOptions} options
       */
      register({ el, state, isOpen = () => !!state?.isOpen, discard = () => state?.close() }) {
        const handle = {
          /** Draws `html` into the window and shows it; `focus` is a selector inside it for the element that takes the focus. */
          show(/** @type {string} */ html, /** @type {string} */ focus = '') {
            el.innerHTML = html;
            el.hidden = false;
            if (focus) /** @type {HTMLElement | null} */ (el.querySelector(focus))?.focus();
          },
          /** Closes the window: its state lets go first, then it leaves the page. */
          close() {
            discard();
            handle.hide();
          },
          /** Takes the window off the page; its state has settled already (or has none). */
          hide() {
            el.hidden = true;
            el.innerHTML = '';
          },
        };
        windows.push({ el, isOpen, close: handle.close });
        return handle;
      },

      /** Escape: closes the first open window. Says whether there was one. */
      closeTopmost() {
        const top = windows.find(w => w.isOpen());
        top?.close();
        return !!top;
      },

      /** A switch of the repository: every window that is open closes, in the order of Escape. */
      closeAll() {
        for (const w of windows) if (w.isOpen()) w.close();
      },

      /** Whether `target` is a window or something inside one. */
      contains: (/** @type {EventTarget | null} */ target) => windows.some(w => w.el.contains(/** @type {Node | null} */ (target))),
    };
  }

  const api = { createOverlays };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BonsaiOverlays = api;
})(typeof window !== 'undefined' ? window : globalThis);
