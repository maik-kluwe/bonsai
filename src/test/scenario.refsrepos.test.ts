import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import * as path from 'path';
import { Scenario } from './scenario';
import type { WebviewPage } from './dom';
import { DETAILS_TO_HOST_TYPES, REFS_TO_HOST_TYPES, TO_HOST_TYPES } from '../window/protocol';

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

  test('the keys work in the menu of the repositories: arrows move the mark, Enter chooses, Escape gives the focus back to the header', async () => {
    const { view, other } = await withTwoRepos();
    const marked = () => [...view.document.querySelectorAll('#menu .mi.active')].map(e => (e.textContent ?? '').replace(/[✓✕\s]/g, ''));
    const btn = view.$<HTMLButtonElement>('#repo-btn');
    btn.focus();
    view.click('#repo-btn', { detail: 1 });
    assert.deepEqual(marked(), [], 'a mouse click marks nothing yet');
    view.key('#repo-btn', 'ArrowDown');
    assert.deepEqual(marked(), [path.basename(s.h.t.dir)]);
    view.key('#repo-btn', 'ArrowDown');
    view.key('#repo-btn', 'ArrowDown');
    assert.deepEqual(marked(), ['Addrepository…'], 'down to the last entry');
    view.key('#repo-btn', 'ArrowDown');
    assert.deepEqual(marked(), [path.basename(s.h.t.dir)], 'and around');
    view.key('#repo-btn', 'ArrowUp');
    assert.deepEqual(marked(), ['Addrepository…'], 'up wraps the other way');
    view.key('#repo-btn', 'Home');
    assert.deepEqual(marked(), [path.basename(s.h.t.dir)]);
    view.key('#repo-btn', 'End');
    assert.deepEqual(marked(), ['Addrepository…']);
    view.key('#repo-btn', 'ArrowUp');
    assert.deepEqual(marked(), ['second-repo']);

    view.key('#repo-btn', 'Enter');
    await s.settle();
    assert.deepEqual(view.sentOf('selectRepo'), [{ type: 'selectRepo', root: other }]);
    assert.equal(view.$('#menu').hidden, true);
    assert.equal(view.document.activeElement, btn, 'the focus is back on the header');

    // Escape closes it as before and hands the focus back as well
    view.click('#repo-btn', { detail: 1 });
    (view.document.activeElement as HTMLElement).blur();
    view.key('#repo-btn', 'ArrowDown');
    view.dom.window.dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(view.$('#menu').hidden, true);
    assert.equal(view.document.activeElement, btn);
    assert.deepEqual(view.sentOf('selectRepo').length, 1, 'Escape chooses nothing');
    assert.deepEqual([...view.errors], []);
  });

  test('opened with the keyboard the menu marks its first entry; Enter on the header with nothing marked closes it; the mouse marks as well', async () => {
    const { view } = await withTwoRepos();
    const marked = () => [...view.document.querySelectorAll('#menu .mi.active')].length;
    view.click('#repo-btn', { detail: 0, bubbles: true } as MouseEventInit);
    assert.equal(view.$('#menu').hidden, false);
    assert.equal(marked(), 1, 'first entry marked');
    assert.match(view.document.querySelector('#menu .mi.active')!.textContent!, new RegExp(path.basename(s.h.t.dir)));

    view.dom.window.document.querySelector('#menu .mi:nth-of-type(2)')!.dispatchEvent(new view.dom.window.MouseEvent('mouseover', { bubbles: true }));
    assert.match(view.document.querySelector('#menu .mi.active')!.textContent!, /second-repo/, 'the pointer moves the mark');
    assert.equal(marked(), 1);

    // Space on a marked entry chooses it, too
    view.key('#repo-btn', ' ');
    await s.settle();
    assert.equal(view.sentOf('selectRepo').length, 1);

    // Nothing marked: Enter keeps its meaning on the button (a keyboard click closes the open menu)
    view.click('#repo-btn', { detail: 1 });
    assert.equal(view.$('#menu').hidden, false);
    view.click('#repo-btn', { detail: 0, bubbles: true } as MouseEventInit);
    assert.equal(view.$('#menu').hidden, true);
  });

  test('a very long repository name is cut to one line in the menu, the full path stays as the tooltip', async () => {
    s = new Scenario();
    s.h.t.write('a.txt', 'one\n'); s.h.t.commit('first commit');
    await s.h.repo.status();
    await s.open();
    const view = await s.openRefs();
    const long = 'a-very-long-repository-name-'.repeat(8);
    view.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: path.basename(s.h.t.dir) }, { root: path.join('x', long), name: long }], selected: s.h.t.dir });
    view.click('#repo-btn');
    const item = entry(view, /a-very-long/);
    assert.equal(item.title, path.join('x', long));
    const lbl = item.querySelector<HTMLElement>('.lbl')!;
    assert.equal(lbl.textContent, long, 'the text is whole, only drawn cut');
    const css = view.css('#menu .lbl');
    assert.deepEqual([css.overflow, css.textOverflow, css.minWidth], ['hidden', 'ellipsis', '0px']);
    assert.equal(view.css('#menu .mi').whiteSpace, 'nowrap');
    assert.match(view.css('#menu').maxWidth, /^(calc\(100vw - 8px\)|\d+px)$/, 'never wider than the view');
    assert.deepEqual([...view.errors], []);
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

describe('the toolbar of the graph view without a repository', () => {
  const acting = '[data-action], #stash-menu, #refresh, #filter, #ref-filter';
  const states = () => [...s.page.document.querySelectorAll<HTMLButtonElement>(acting)].map(b => b.disabled);

  test('has nothing to act on: Fetch, Pull, Push and the rest are off and do nothing, until a repository is there', async () => {
    s = new Scenario();
    s.h.t.write('a.txt', 'one\n'); s.h.t.commit('first commit');
    await s.h.repo.status();
    await s.open();
    assert.ok(states().length >= 8, 'the buttons are found');
    assert.ok(states().every(d => !d), 'with a repository all are on');

    s.page.send({ type: 'repos', repos: [], selected: undefined });
    assert.ok(states().every(d => d), `all off, but: ${states()}`);
    assert.equal(s.page.$<HTMLButtonElement>('#activity').disabled, false, 'the activity list covers all repositories');
    for (const action of ['fetch', 'pull', 'push', 'branch', 'stash']) {
      await s.click(`[data-action="${action}"]`);
      assert.equal(s.page.$('#fetchdlg').hidden && s.page.$('#pushdlg').hidden, true, `${action} opens nothing`);
    }
    assert.deepEqual([...s.page.sentOf('fetch'), ...s.page.sentOf('pull'), ...s.page.sentOf('action')], [], 'and sends nothing');

    s.page.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: 'again' }], selected: s.h.t.dir });
    assert.ok(states().every(d => !d), 'a repository opens: all are on again');
  });
});

describe('the Bonsai tab without a repository', () => {
  const shown = () => ['#sidebar', '#nav', '#center', '#c-subject', '#c-commit'].map(sel => {
    for (let e: HTMLElement | null = s.page.$(sel); e; e = e.parentElement) if (e.hidden) return false;
    return true;
  });

  test('shows a note and a button to add one in place of the navigation, the sidebar and the commit box, and is back with a repository', async () => {
    s = new Scenario();
    s.h.t.write('a.txt', 'one\n'); s.h.t.commit('first commit');
    await s.h.repo.status();
    await s.open();
    assert.equal(s.page.$('#no-repo').hidden, true);
    await s.click('[data-view="changes"]'); // the commit box belongs to this view
    assert.deepEqual(shown(), [true, true, true, true, true]);
    s.page.type('#c-subject', 'draft');

    s.page.send({ type: 'repos', repos: [], selected: undefined });
    assert.equal(s.page.$('#no-repo').hidden, false);
    assert.equal(s.page.text('#no-repo p'), 'No repository is open.');
    assert.equal(s.page.text('#no-repo-add'), 'Add repository…');
    assert.deepEqual(shown(), [false, false, false, false, false]);
    assert.equal(s.page.$<HTMLSelectElement>('#repo').options[0].text, 'No repository', 'the dropdown stays');
    assert.equal(s.page.$<HTMLButtonElement>('#activity').disabled, false);

    await s.click('#no-repo-add');
    assert.deepEqual(s.page.sentOf('addRepo'), [{ type: 'addRepo' }]);
    assert.deepEqual(s.windowMessages.filter(m => m.type === 'addRepo'), [{ type: 'addRepo' }], 'the host gets it');

    s.page.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: 'again' }], selected: s.h.t.dir });
    assert.equal(s.page.$('#no-repo').hidden, true);
    assert.deepEqual(shown(), [true, true, true, true, true]);
    assert.equal(s.page.$<HTMLInputElement>('#c-subject').value, 'draft', 'what was typed is still there');
    assert.deepEqual(s.page.errors, []);
  });

  test('the Details tab may not send the way to add a repository', () => {
    assert.ok(!DETAILS_TO_HOST_TYPES.includes('addRepo'));
    assert.ok(TO_HOST_TYPES.includes('addRepo'));
  });
});
