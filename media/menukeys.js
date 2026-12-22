// Keyboard for the context menu: arrow keys move the mark, Enter chooses, Escape returns the focus to what opened the
// menu. The menu itself (drawing, clicks, closing) stays in each page; this only adds the keys. Runs in the webview
// (window.BonsaiMenuKeys) and in the tests.
(function (root) {
  /**
   * @param {HTMLElement} menu  the `#menu` element of the page; it is `hidden` while closed
   * @param {Window} win  the window whose keys it listens to
   * @returns {{ shown(markFirst?: boolean): void }}  `shown` is called by the page right after it has drawn and shown the menu
   */
  function attach(menu, win = /** @type {any} */ (root)) {
    const doc = menu.ownerDocument;
    /** What had the focus when the menu opened: the button, or the element a right-click landed on. @type {HTMLElement | null} */
    let opener = null;
    const items = () => /** @type {HTMLElement[]} */ ([...menu.querySelectorAll('.mi')]);
    const marked = () => items().find(el => el.classList.contains('active')) ?? null;
    /** @param {HTMLElement | undefined} el */
    const mark = el => {
      for (const it of items()) it.classList.toggle('active', it === el);
      el?.scrollIntoView?.({ block: 'nearest' });
    };
    const giveBack = () => {
      if (opener && opener.isConnected && opener !== doc.body) opener.focus();
    };

    // A mouse over an entry moves the mark with it, so that the pointer and the keys never mark two entries
    menu.addEventListener('mouseover', e => {
      const el = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest?.('.mi'));
      if (el && menu.contains(el)) mark(el);
    });

    // Capture phase: while the menu is open its keys must not reach the lists behind it (arrows move a selection there)
    win.addEventListener('keydown', /** @param {KeyboardEvent} e */ e => {
      if (menu.hidden) return;
      const list = items();
      const at = marked();
      const i = at ? list.indexOf(at) : -1;
      /** @param {number} to */
      const go = to => { e.preventDefault(); e.stopPropagation(); if (list.length) mark(list[(to + list.length) % list.length]); };
      switch (e.key) {
        case 'ArrowDown': return go(i + 1);
        case 'ArrowUp': return go(i < 0 ? -1 : i - 1);
        case 'Home': return go(0);
        case 'End': return go(-1);
        case 'Enter':
        case ' ':
          // Nothing marked: the key keeps its own meaning (on the button that opened the menu: close it again)
          if (!at) return;
          e.preventDefault(); e.stopPropagation();
          at.click();
          // A choice that opens a window has put the focus there; otherwise it goes back to where it was
          if (menu.hidden && (!doc.activeElement || doc.activeElement === doc.body || menu.contains(doc.activeElement))) giveBack();
          return;
        case 'Escape':
          // The page closes the menu (and decides what else Escape closes); the focus returns here
          giveBack();
          return;
      }
    }, true);

    return {
      shown(markFirst = false) {
        const a = doc.activeElement;
        opener = a instanceof /** @type {any} */ (doc.defaultView).HTMLElement ? a : null;
        mark(markFirst ? items()[0] : undefined);
      },
    };
  }

  const api = { attach };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BonsaiMenuKeys = api;
})(typeof window !== 'undefined' ? window : globalThis);
