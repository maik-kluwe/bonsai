import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { JSDOM } from 'jsdom';
import { Scenario } from './scenario';
import { lines } from './helpers';

const { createOverlays }: { createOverlays(): any } = require('../../media/overlays.js');

describe('overlays: the registry', () => {
  /** Three windows with a state each, registered in the order of Escape: a, b, c. */
  function setup() {
    const { document } = new JSDOM('<div id="a" hidden></div><div id="b" hidden></div><div id="c" hidden></div><p id="out">outside</p>').window;
    const log: string[] = [];
    const overlays = createOverlays();
    const make = (name: string) => {
      const el = document.getElementById(name)!;
      const state = { isOpen: false, close() { this.isOpen = false; log.push(`${name} closed`); } };
      const handle = overlays.register({ el, state });
      return { el, state, handle, open(html = `<button>${name}</button>`) { state.isOpen = true; handle.show(html); } };
    };
    const [a, b, c] = ['a', 'b', 'c'].map(make);
    return { overlays, a, b, c, log, out: document.getElementById('out')! };
  }

  test('show draws the window and focuses what is asked for; close lets go of the state and clears it', () => {
    const { a, log } = setup();
    a.state.isOpen = true;
    a.handle.show('<input id="x"><button id="y"></button>', '#y');
    assert.equal(a.el.hidden, false);
    assert.equal(a.el.ownerDocument.activeElement?.id, 'y');
    a.handle.close();
    assert.deepEqual([a.el.hidden, a.el.innerHTML, a.state.isOpen, log], [true, '', false, ['a closed']]);
  });

  test('hide takes the window off without touching its state', () => {
    const { a, log } = setup();
    a.open();
    a.handle.hide();
    assert.deepEqual([a.el.hidden, a.el.innerHTML, a.state.isOpen, log], [true, '', true, []]);
  });

  test('Escape closes the first open window in the order of registration, one per press', () => {
    const { overlays, a, b, c, log } = setup();
    assert.equal(overlays.closeTopmost(), false, 'nothing open');
    c.open(); b.open(); a.open();
    assert.deepEqual([overlays.closeTopmost(), overlays.closeTopmost(), overlays.closeTopmost(), overlays.closeTopmost()], [true, true, true, false]);
    assert.deepEqual(log, ['a closed', 'b closed', 'c closed'], 'not the order they were opened in');
  });

  test('a window can say it is open by something else than its state, and settle itself on closing', () => {
    const { document } = new JSDOM('<div id="r" hidden></div>').window;
    const el = document.getElementById('r')!;
    const log: string[] = [];
    const overlays = createOverlays();
    overlays.register({ el, isOpen: () => !el.hidden, discard: () => log.push('discarded') });
    assert.equal(overlays.closeTopmost(), false);
    el.hidden = false;
    assert.equal(overlays.closeTopmost(), true);
    assert.deepEqual([el.hidden, log], [true, ['discarded']]);
  });

  test('closeAll closes every open window and leaves the others alone', () => {
    const { overlays, a, b, c, log } = setup();
    a.open(); c.open();
    overlays.closeAll();
    assert.deepEqual(log, ['a closed', 'c closed']);
    assert.deepEqual([a, b, c].map(w => w.el.hidden), [true, true, true]);
  });

  test('contains tells what is inside a window from what is outside', () => {
    const { overlays, a, out } = setup();
    a.open('<button id="in">in</button>');
    const inner = a.el.querySelector('#in');
    assert.deepEqual([overlays.contains(inner), overlays.contains(a.el), overlays.contains(out), overlays.contains(null)], [true, true, false, false]);
    a.handle.close();
    assert.equal(overlays.contains(inner), false, 'a window that is closed holds nothing');
  });
});

// The page registers its windows with this registry; these tests drive the real page (jsdom) with all of them open at once.

let s: Scenario;
afterEach(() => s?.dispose());

const ASK = { type: 'ask', id: 77, question: { kind: 'buttons', message: 'Sure?', buttons: ['Yes'] } };
const PULL = { type: 'ask', id: 78, question: { kind: 'pull', info: { remote: 'origin', branch: 'main', remotes: [{ name: 'origin', branches: ['main'] }], into: 'main', rebase: false } } };
const PUSH_RESULT = { type: 'pushResult', output: 'remote: all done' };
const CONFLICTS = { type: 'conflicts', files: ['a.txt'], output: 'CONFLICT' };

/** Local changes in two files; the stash window is open (through the menu of a changed file), and the others on top of it. */
async function stashAndOthers() {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', lines(10)); t.commit('base');
  t.write('a.txt', 'changed\n'); t.write('new.txt', 'n\n');
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
  await s.click('.nav-item[data-view="changes"]');
  await s.rightClickAndChoose('#unstaged li', /^Stash/);
  await openTheRest([CONFLICTS]);
  return ['#askdlg', '#stashdlg', '#pushdlg', '#fetchdlg', '#conflictdlg'];
}

/** A merge that stops on a conflict with the merge dialog open (the conflict window of the merge is there, too), and the others on top of it. */
async function mergeAndOthers() {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', lines(10)); t.commit('base');
  t.git('checkout', '-q', '-b', 'topic');
  const topic = lines(10).split('\n'); topic[4] = 'topic five'; t.write('a.txt', topic.join('\n')); t.commit('topic edits');
  t.git('checkout', '-q', 'main');
  const main = lines(10).split('\n'); main[4] = 'main five'; t.write('a.txt', main.join('\n')); t.commit('main edits');
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
  await s.rightClick('#refs .ref[data-name="topic"]');
  await s.menu(/^Merge into/);
  await s.click('#mergebar button');
  await s.click('#unstaged li');
  await s.click('#diff [data-file="merge"]');
  await openTheRest([]);
  return ['#askdlg', '#pushdlg', '#fetchdlg', '#conflictdlg', '#mergedlg'];
}

/** What the host and the toolbar open besides: a question (the checkout and the pull dialog are questions, too, and one question is open at a time: they are tested below), the server's answer to a push, a fetch. */
async function openTheRest(more: object[]) {
  for (const m of [...more, PUSH_RESULT, ASK]) s.page.send(m as never);
  await s.click('[data-action="fetch"]');
}

const setups = { 'with the stash window': stashAndOthers, 'with the merge dialog': mergeAndOthers };
const visible = (ids: string[]) => ids.filter(id => !s.page.$(id).hidden);

for (const [name, setup] of Object.entries(setups)) {
  describe(`the windows of the page, ${name}`, () => {
    test('Escape closes one window at a time in a fixed order: the menu, the questions and windows, the Activity popup last', async () => {
      const windows = await setup();
      assert.deepEqual(visible(windows), windows, 'precondition: every window is open');
      await s.click('#activity');
      await s.rightClick('#refs .ref[data-kind]');
      const all = ['#menu', ...windows, '#activity-pop'];
      assert.deepEqual(visible(all), all, 'precondition: the menu and the popup are open as well');

      const closed: string[] = [];
      for (let left = visible(all); left.length; left = visible(all)) {
        await s.key('body', 'Escape');
        const now = visible(all);
        assert.equal(now.length, left.length - 1, `one window per Escape (${left} -> ${now})`);
        closed.push(left.find(id => !now.includes(id))!);
      }
      assert.deepEqual(closed, all, 'the menu first, then in the order of the list, the popup last');
      assert.deepEqual(s.page.errors, []);
    });

    test('another repository closes every window and cancels the question, and leaves the Activity popup', async () => {
      const windows = await setup();
      await s.click('#activity');
      s.page.sent.length = 0;
      const other = s.h.t.dir + '-elsewhere';
      s.page.send({ type: 'repos', repos: [{ root: other, name: 'elsewhere' }], selected: other });
      assert.deepEqual(visible(windows), [], 'no window is left');
      assert.equal(s.page.$('#activity-pop').hidden, false, 'the popup covers all repositories');
      assert.deepEqual(s.page.sent.filter(m => m.type === 'answer').map(m => (m as any).id), [77], 'the question is answered (cancelled) once');
      assert.deepEqual(s.page.errors, []);
    });

    test('the second click of a double click that closed a window does not reach what lay under it', async () => {
      const windows = await setup();
      const press = (selector: string, detail: number, types: string[]) => {
        for (const type of types) s.page.$(selector).dispatchEvent(new s.page.dom.window.MouseEvent(type, { bubbles: true, cancelable: true, detail }));
      };
      const refreshes = () => s.page.sent.filter(m => m.type === 'refresh').length;
      for (const id of windows) {
        const inside = `${id} button, ${id} input, ${id} li, ${id}`;
        const before = refreshes();
        press(inside.split(', ').find(sel => s.page.document.querySelector(sel))!, 1, ['mousedown']); // the first click is not played: it would press the button
        press('#refresh', 2, ['mousedown', 'mouseup', 'click', 'dblclick']);
        assert.equal(refreshes(), before, `${id}: the second click is swallowed`);
      }
      const before = refreshes();
      press('#refresh', 1, ['mousedown', 'mouseup', 'click']);
      press('#refresh', 2, ['mousedown', 'mouseup', 'click', 'dblclick']);
      assert.equal(refreshes(), before + 2, 'a double click that began outside every window goes through');
      await s.settle(); // the host answers the refreshes
    });
  });
}

describe('the pull dialog among the windows', () => {
  test('is a question: Escape cancels it, and another repository closes it and cancels it once', async () => {
    s = new Scenario();
    await s.open();
    s.page.send(PULL as never);
    assert.equal(s.page.$('#pulldlg').hidden, false);
    s.page.sent.length = 0;
    await s.key('body', 'Escape');
    assert.equal(s.page.$('#pulldlg').hidden, true);
    assert.deepEqual(s.page.sentOf('answer'), [{ type: 'answer', id: 78 }]);

    s.page.send(PULL as never);
    s.page.sent.length = 0;
    const other = s.h.t.dir + '-elsewhere';
    s.page.send({ type: 'repos', repos: [{ root: other, name: 'elsewhere' }], selected: other });
    assert.equal(s.page.$('#pulldlg').hidden, true);
    assert.deepEqual(s.page.sentOf('answer'), [{ type: 'answer', id: 78 }]);
    assert.deepEqual(s.page.errors, []);
  });
});
