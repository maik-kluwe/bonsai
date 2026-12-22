import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { Scenario } from './scenario';

// The context menus of the graph view and of the details tab use the same keys as the menu of the repositories: arrows move
// the mark, Enter chooses, Escape closes (and the order of Escape stays: the menu first).

let s: Scenario;
afterEach(() => s?.dispose());

const marked = (doc: Document) => [...doc.querySelectorAll('#menu .mi.active')].map(e => (e.textContent ?? '').trim());

describe('keys in the context menus', () => {
  test('graph view: the arrows move the mark, Enter chooses; the mouse still works and Escape closes the menu before anything else', async () => {
    s = new Scenario();
    s.h.t.write('a.txt', 'one\n'); s.h.t.commit('first commit');
    s.h.t.git('branch', 'feature');
    await s.h.repo.status();
    await s.open();
    const page = s.page;
    page.rightClick('#refs .ref');
    assert.equal(page.$('#menu').hidden, false);
    assert.deepEqual(marked(page.document), [], 'a right-click marks nothing');
    const first = page.document.querySelector('#menu .mi')!.textContent!.trim();
    page.key('#menu', 'ArrowDown');
    assert.deepEqual(marked(page.document), [first]);
    page.key('#menu', 'ArrowUp');
    assert.equal(marked(page.document).length, 1, 'wraps to the last entry');
    assert.notEqual(marked(page.document)[0], first);

    // A key of the menu does not reach the lists behind it
    const stopped = new page.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    let reached = false;
    page.$('#refs').addEventListener('keydown', () => { reached = true; });
    page.$('#refs').dispatchEvent(stopped);
    assert.equal(reached, false);
    assert.equal(stopped.defaultPrevented, true);

    page.key('#menu', 'Home');
    page.key('#menu', 'Enter');
    await s.settle();
    assert.equal(page.$('#menu').hidden, true, 'closed after the choice');
    assert.ok(page.sent.length > 0);

    // Mouse as before
    page.rightClick('#refs .ref');
    page.click('#menu .mi[data-i="0"]');
    assert.equal(page.$('#menu').hidden, true);

    // Escape closes the menu, and only the menu
    page.rightClick('#refs .ref');
    page.key('#menu', 'ArrowDown');
    page.dom.window.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(page.$('#menu').hidden, true);
    assert.deepEqual([...page.errors], []);
  });
});
