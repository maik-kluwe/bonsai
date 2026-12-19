import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import * as path from 'path';
import { Scenario } from './scenario';
import type { WebviewPage } from './dom';
import { REFS_TO_HOST_TYPES } from '../window/protocol';

// README, "Follow the history": the view of the refs in the Activity Bar also manages the open repositories. The view is
// media/refsview.js in jsdom; what the Git extension does with "add" and "close" is the controller's part
// (controller.repos.test.ts), so these scenarios end with the message the view sends.

let s: Scenario;
afterEach(() => s?.dispose());

/** The view of the refs of a repository with a branch, and a second repository the Git extension has open. */
async function withTwoRepos(): Promise<{ view: WebviewPage; other: string }> {
  s = new Scenario();
  s.h.t.write('a.txt', 'one\n'); s.h.t.commit('first commit');
  s.h.t.git('branch', 'feature');
  await s.h.repo.status();
  await s.open();
  const view = await s.openRefs();
  const other = path.join(path.dirname(s.h.t.dir), 'second-repo');
  view.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: path.basename(s.h.t.dir) }, { root: other, name: 'second-repo' }], selected: s.h.t.dir });
  return { view, other };
}

/** The entries of the open menu as the user reads them: ✓ for the one shown, ✕ at the end of a repository. */
const entries = (view: WebviewPage) => [...view.document.querySelectorAll('#menu .mi')].map(e => (e.textContent ?? '').replace(/\s+/g, ' ').trim());
const entry = (view: WebviewPage, label: RegExp) => {
  const el = [...view.document.querySelectorAll<HTMLElement>('#menu .mi')].find(e => label.test(e.textContent ?? ''));
  if (!el) throw new Error(`no entry ${label}: ${entries(view).join(' | ')}`);
  return el;
};

describe('the repositories in the header of the view of the refs', () => {
  test('the header names the repository shown; its menu lists the open ones with a check, and a click on another one shows it', async () => {
    const { view, other } = await withTwoRepos();
    assert.equal(view.text('#repo-name'), path.basename(s.h.t.dir));
    assert.equal(view.$('#norepo').hidden, true);
    assert.equal(view.$('#menu').hidden, true, 'closed until asked');

    view.click('#repo-btn');
    assert.equal(view.$('#menu').hidden, false);
    assert.deepEqual(entries(view), [`✓${path.basename(s.h.t.dir)}✕`, 'second-repo✕', 'Add repository…']);
    assert.ok(view.document.querySelector('#menu .msep'), 'a line before "Add repository…"');
    assert.equal(entry(view, /second-repo/).title, other, 'the path as tooltip');

    entry(view, /second-repo/).click();
    await s.settle();
    assert.deepEqual(view.sentOf('selectRepo'), [{ type: 'selectRepo', root: other }]);
    assert.equal(view.$('#menu').hidden, true, 'closed after a choice');
    assert.deepEqual(s.windowMessages.filter(m => m.type === 'selectRepo'), [{ type: 'selectRepo', root: other }], 'the host gets it');
  });

  test('the repository shown is not chosen again, and the menu closes with Escape, a click elsewhere and a second click on the header', async () => {
    const { view } = await withTwoRepos();
    view.click('#repo-btn');
    entry(view, new RegExp(path.basename(s.h.t.dir))).click();
    assert.deepEqual(view.sentOf('selectRepo'), []);
    assert.equal(view.$('#menu').hidden, true);

    view.click('#repo-btn');
    view.dom.window.dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(view.$('#menu').hidden, true, 'Escape');
    view.click('#repo-btn');
    view.$('#refs').dispatchEvent(new view.dom.window.MouseEvent('mousedown', { bubbles: true }));
    assert.equal(view.$('#menu').hidden, true, 'a press elsewhere');
    view.click('#repo-btn');
    view.$('#repo-btn').dispatchEvent(new view.dom.window.MouseEvent('mousedown', { bubbles: true })); // the press closes it first (window), the click must not open it again
    view.click('#repo-btn');
    assert.equal(view.$('#menu').hidden, true, 'the header closes the menu it opened');
    assert.deepEqual([...view.errors], []);
  });

  test('the ✕ of a repository closes that one, "Add repository…" asks for a folder; neither selects anything', async () => {
    const { view, other } = await withTwoRepos();
    view.click('#repo-btn');
    entry(view, /second-repo/).querySelector<HTMLElement>('.mx')!.click();
    await s.settle();
    assert.deepEqual(view.sentOf('closeRepo'), [{ type: 'closeRepo', root: other }]);
    assert.deepEqual(view.sentOf('selectRepo'), [], 'the click on the ✕ is no click on the entry');
    assert.equal(view.$('#menu').hidden, true);

    view.click('#repo-btn');
    entry(view, /^Add repository/).click();
    await s.settle();
    assert.deepEqual(view.sentOf('addRepo'), [{ type: 'addRepo' }]);
    assert.deepEqual(s.refused, [], 'a list of the refs may send all three');
    assert.deepEqual(view.sent.map(m => m.type).filter(type => !REFS_TO_HOST_TYPES.includes(type)), []);
  });

  test('the ✕ names the repository for a screen reader, and a list that may not send closeRepo has no ✕', async () => {
    const { view } = await withTwoRepos();
    view.click('#repo-btn');
    assert.equal(view.$('#menu .mx').getAttribute('aria-label'), `Close ${path.basename(s.h.t.dir)}`);

    const i = REFS_TO_HOST_TYPES.indexOf('closeRepo');
    REFS_TO_HOST_TYPES.splice(i, 1);
    try {
      const again = await s.openRefs();
      again.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: 'x' }], selected: s.h.t.dir });
      again.click('#repo-btn');
      assert.equal(again.document.querySelectorAll('#menu .mx').length, 0);
      assert.deepEqual(entries(again), ['✓x', 'Add repository…']);
    } finally {
      REFS_TO_HOST_TYPES.splice(i, 0, 'closeRepo');
    }
  });

  test('another repository shown empties the tree until its refs come, and the header follows', async () => {
    const { view, other } = await withTwoRepos();
    assert.ok(view.document.querySelector('#refs .ref'), 'refs of the first');
    view.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: path.basename(s.h.t.dir) }, { root: other, name: 'second-repo' }], selected: other });
    assert.equal(view.text('#repo-name'), 'second-repo');
    assert.equal(view.document.querySelector('#refs .ref'), null);
    view.click('#repo-btn');
    assert.match(entries(view)[1], /^✓second-repo/);
  });

  test('without a repository the view says so and offers to add one, in place of the lists', async () => {
    const { view } = await withTwoRepos();
    view.send({ type: 'repos', repos: [], selected: undefined });
    assert.equal(view.text('#repo-name'), 'No repository');
    assert.equal(view.$('#norepo').hidden, false);
    assert.equal(view.text('#norepo p'), 'No repository is open.');
    assert.deepEqual([view.$('#nav').hidden, view.$('#ref-filter').hidden, view.$('#refs').hidden], [true, true, true]);
    assert.equal(view.document.querySelector('#refs .ref'), null, 'nothing of the old repository is left');

    view.click('#add-repo');
    await s.settle();
    assert.deepEqual(view.sentOf('addRepo'), [{ type: 'addRepo' }]);

    view.click('#repo-btn');
    assert.deepEqual(entries(view), ['Add repository…'], 'only the way to add one');

    // A repository opens: the lists are back
    view.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: 'again' }], selected: s.h.t.dir });
    assert.deepEqual([view.$('#norepo').hidden, view.$('#nav').hidden, view.$('#refs').hidden], [true, false, false]);
    assert.deepEqual(view.errors, []);
  });
});
