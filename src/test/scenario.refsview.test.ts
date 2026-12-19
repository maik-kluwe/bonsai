import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { Scenario } from './scenario';
import type { WebviewPage } from './dom';
import { REFS_TO_HOST_TYPES } from '../window/protocol';

// README, "Follow the history": the list of the refs in a view of its own, next to the graph view. The view is
// media/refsview.js in jsdom; the scenario hands it what the controller sends a list of the refs, and runs only what
// such a list may send.

let s: Scenario;
afterEach(() => s?.dispose());

/** main with a tag, a stash and a new file, a branch feature/login that forked off earlier, and the view of the refs. */
async function withView(): Promise<WebviewPage> {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', 'one\n'); t.commit('first commit');
  t.git('checkout', '-q', '-b', 'feature/login');
  t.write('b.txt', 'login\n'); t.commit('add login');
  t.git('checkout', '-q', 'main');
  t.write('c.txt', 'more\n'); t.commit('main moves on');
  t.git('tag', 'v1.0');
  t.write('a.txt', 'changed\n'); t.git('stash', 'push', '-q', '-m', 'parked');
  t.write('new.txt', 'new\n');
  await s.h.repo.status();
  await s.open();
  return s.openRefs();
}

/** The groups, folders and refs of a tree, as the user reads them. */
const tree = (page: WebviewPage) => [...page.document.querySelectorAll('#refs .gtitle, #refs .frow, #refs .ref')].map(e => (e.textContent ?? '').trim());
const menuOf = (page: WebviewPage) => [...page.document.querySelectorAll('#menu .mi')].map(e => (e.textContent ?? '').trim());
const dblclick = (page: WebviewPage, selector: string) => page.$(selector).dispatchEvent(new page.dom.window.MouseEvent('dblclick', { bubbles: true }));
/** Clicks the entry of the open menu of `page` whose text matches. */
function choose(page: WebviewPage, label: RegExp) {
  const entry = [...page.document.querySelectorAll<HTMLElement>('#menu .mi')].find(e => label.test(e.textContent ?? ''));
  if (!entry) throw new Error(`no menu entry ${label}: ${menuOf(page).join(' | ')}`);
  entry.click();
}
/** Everything the view sent is something a list of the refs may send, and the host refused nothing. */
function onlyAllowed(view: WebviewPage) {
  assert.deepEqual(view.sent.map(m => m.type).filter(type => !REFS_TO_HOST_TYPES.includes(type)), []);
  assert.deepEqual(s.refused, []);
}

describe('the view of the refs', () => {
  test('draws the same tree as the sidebar of the graph view, and a click shows the ref or the view in the graph view', async () => {
    const view = await withView();
    assert.deepEqual(tree(view), ['Branches', 'feature', 'login', '✓main', 'Remotes', 'Tags', 'v1.0', 'Stashes', 'parked']);
    assert.equal(view.$('#refs').innerHTML, s.page.$('#refs').innerHTML, 'the HTML of the sidebar');
    assert.equal(view.text('#changes-count'), '1', 'the number of local changes');

    const { t } = s.h;
    const login = t.git('rev-parse', 'feature/login').trim();
    view.click('#refs .ref[data-name="feature/login"]');
    await s.settle();
    assert.deepEqual(view.sent.at(-1), { type: 'reveal', target: { kind: 'ref', refKind: 'head', name: 'feature/login', hash: login }, root: t.dir }, 'stamped with the repository');
    assert.ok(view.$('#refs .ref[data-name="feature/login"]').classList.contains('sel'), 'marked in the view');
    assert.equal(s.page.$('#refs .ref.sel').dataset.name, 'feature/login', 'marked in the graph view');
    assert.match(s.page.text('.row.selected'), /add login/, 'its commit selected in the graph');

    view.click('#refs .ref[data-kind="stash"]');
    await s.settle();
    assert.deepEqual(view.sentOf('reveal').at(-1)?.target, { kind: 'ref', refKind: 'stash', name: 'On main: parked', hash: t.git('rev-parse', 'stash@{0}').trim() });

    view.click('.nav-item[data-view="changes"]');
    await s.settle();
    assert.deepEqual(view.sentOf('reveal').at(-1)?.target, { kind: 'view', view: 'changes' });
    assert.equal(s.page.$('#changes-view').hidden, false, 'Local Changes in the graph view');
    view.click('.nav-item[data-view="graph"]');
    await s.settle();
    assert.equal(s.page.$('#graph-view').hidden, false, 'the commits in the graph view');

    onlyAllowed(view);
    assert.deepEqual([...view.errors, ...s.page.errors], []);
  });

  test('a double click checks out a remote branch as its tracking branch, and applies a stash', async () => {
    s = new Scenario().withServer();
    s.colleaguePushes('a.txt', 3, 'their line', 'feat');
    s.h.t.git('fetch', '-q', 'origin');
    s.editLocally('b.txt', 2, 'parked line');
    s.h.t.git('stash', 'push', '-q', '-m', 'parked');
    await s.h.repo.status();
    await s.open();
    const view = await s.openRefs();

    // Nothing to drop a branch on in this view: a drag does not start
    const drag = new view.dom.window.Event('dragstart', { bubbles: true, cancelable: true });
    view.$('#refs .ref[data-kind="head"]').dispatchEvent(drag);
    assert.equal(drag.defaultPrevented, true, 'a branch is not dragged');

    dblclick(view, '#refs .ref[data-name="origin/feat"]');
    await s.settle();
    assert.deepEqual(view.sentOf('checkout'), [{ type: 'checkout', ref: 'feat' }]);
    assert.equal(s.h.t.git('branch', '--show-current').trim(), 'feat');
    assert.equal(s.h.t.git('rev-parse', '--abbrev-ref', 'feat@{upstream}').trim(), 'origin/feat', 'a tracking branch');
    assert.equal(view.$('#refs .ref.current').dataset.name, 'feat', 'the view shows the new current branch');

    dblclick(view, '#refs .ref[data-kind="stash"]');
    await s.settle();
    assert.equal(view.sentOf('stashAction').at(-1)?.action, 'apply');
    assert.match(readFileSync(path.join(s.h.t.dir, 'b.txt'), 'utf8'), /parked line/, 'the stash applied');
    assert.equal(view.text('#changes-count'), '1', 'its change counted in the view');
    onlyAllowed(view);
    assert.deepEqual(view.errors, []);
  });

  test('its context menu offers what the sidebar offers, but nothing that needs a window of the graph view; it closes on Escape', async () => {
    const view = await withView();
    // The answers cancel: what an entry sends is seen, nothing is done
    Object.assign(s.h.ui, { confirmAnswer: false, chooseAnswer: () => undefined, inputAnswer: undefined, pickAnswer: () => undefined, pickManyAnswer: () => undefined });

    const both = async (selector: string) => {
      s.page.rightClick(selector);
      view.rightClick(selector);
      return { graph: menuOf(s.page), view: menuOf(view) };
    };
    const login = await both('#refs .ref[data-name="feature/login"]');
    assert.ok(login.graph.includes('Push…'), `precondition: the sidebar has Push…: ${login.graph}`);
    assert.deepEqual(login.view, login.graph.filter(e => e !== 'Push…'), 'a branch: all but the push window');
    assert.doesNotMatch(view.$('#menu').innerHTML, /msep"><\/div><div class="msep/, 'no separator next to another');
    const main = await both('#refs .ref[data-name="main"]');
    assert.deepEqual(main.view, main.graph.filter(e => e !== 'Push…'), 'the current branch');
    for (const selector of ['#refs .ref[data-kind="tag"]', '#refs .ref[data-kind="stash"]']) {
      const m = await both(selector);
      assert.deepEqual(m.view, m.graph, `${selector}: everything (a tag's Push… asks a question, no window)`);
    }
    assert.ok(menuOf(view).length > 0 && !view.$('#menu').hidden);
    view.key('#refs', 'Escape');
    assert.equal(view.$('#menu').hidden, true, 'Escape closes the menu');

    view.rightClick('#refs .ref[data-name="feature/login"]');
    choose(view, /^Copy name$/);
    await s.settle();
    assert.equal(view.$('#menu').hidden, true, 'closed after a choice');
    assert.deepEqual(s.windowMessages.at(-1), { type: 'copy', text: 'feature/login' });
    const asked = s.h.ui.asked.length;
    view.rightClick('#refs .ref[data-name="feature/login"]');
    choose(view, /^Delete/);
    await s.settle();
    assert.ok(s.h.ui.asked.length > asked, 'the deletion asks');
    assert.equal(s.h.t.git('branch', '--list', 'feature/login').trim(), 'feature/login', 'cancelled');
    view.rightClick('#refs .ref[data-kind="tag"]');
    choose(view, /^Push/);
    await s.settle();
    assert.deepEqual(view.sentOf('pushTag'), [{ type: 'pushTag', name: 'v1.0' }], 'a tag is pushed after a question, which the graph view asks');

    onlyAllowed(view);
    assert.deepEqual(view.errors, []);
  });

  test('leaves out a menu entry whose message the page does not name as allowed', async () => {
    // The page learns from the host what a list may send; here one type less than REFS_TO_HOST_TYPES has
    const i = REFS_TO_HOST_TYPES.indexOf('deleteBranch');
    REFS_TO_HOST_TYPES.splice(i, 1);
    try {
      const view = await withView();
      view.rightClick('#refs .ref[data-name="feature/login"]');
      assert.ok(menuOf(view).includes('Rename…') && !menuOf(view).includes('Delete…'), menuOf(view).join(' | '));
    } finally {
      REFS_TO_HOST_TYPES.splice(i, 0, 'deleteBranch');
    }
  });

  test('keeps its filter and its folders in its own state, apart from the graph view, and gets them back after a reload', async () => {
    const view = await withView();
    view.type('#ref-filter', 'login');
    assert.deepEqual(tree(view), ['Branches', 'feature', 'login']);
    assert.equal(view.state?.refFilter, 'login');
    assert.equal(s.page.state?.refFilter, undefined, 'the graph keeps nothing of it');
    assert.equal(tree(s.page).length, 9, 'the sidebar of the graph unfiltered');

    view.type('#ref-filter', '');
    const open = (page: WebviewPage, key: string) => !page.$(`#refs [data-key="${key}"]`).parentElement?.classList.contains('collapsed');
    assert.deepEqual([open(view, 'Branches/feature'), open(view, 'Tags')], [false, false], 'precondition: closed');
    view.click('#refs .frow[data-key="Branches/feature"]');
    view.click('#refs .gtitle[data-key="Tags"]');
    assert.deepEqual([open(view, 'Branches/feature'), open(view, 'Tags')], [true, true], 'opened by a click');
    assert.deepEqual([open(s.page, 'Branches/feature'), open(s.page, 'Tags')], [false, false], 'the graph view keeps its own');
    assert.ok((view.state?.expanded as string[]).includes('Branches/feature'));
    assert.ok(!(view.state?.collapsed as string[]).includes('Tags'));

    view.type('#ref-filter', 'v1');
    const again = await s.openRefs(view.state);
    assert.equal(again.$<HTMLInputElement>('#ref-filter').value, 'v1', 'the filter after a reload');
    assert.deepEqual(tree(again), ['Tags', 'v1.0']);
    again.type('#ref-filter', '');
    assert.deepEqual([open(again, 'Branches/feature'), open(again, 'Tags')], [true, true], 'the folders after a reload');
    assert.deepEqual(again.errors, []);
  });

  test('drops what is about another repository; repos of another one empties it until its refs come', async () => {
    const view = await withView();
    const elsewhere = path.join(path.dirname(s.h.t.dir), 'elsewhere');
    const before = view.$('#refs').innerHTML;
    view.send({ type: 'refsData', refs: [], changeCount: 5, root: elsewhere });
    view.send({ type: 'branchCreated', name: 'main', root: elsewhere });
    view.send({ type: 'error', message: 'not ours', root: elsewhere });
    assert.equal(view.$('#refs').innerHTML, before, 'the tree');
    assert.equal(view.text('#changes-count'), '1');
    assert.equal(view.$('#error').hidden, true, 'an error of another repository');

    view.rightClick('#refs .ref[data-name="main"]');
    view.send({ type: 'repos', repos: [{ root: elsewhere, name: 'elsewhere' }], selected: elsewhere });
    assert.equal(view.$('#menu').hidden, true, 'the menu of the old repository');
    assert.deepEqual(tree(view), [], 'the refs of the old repository');
    assert.equal(view.text('#changes-count'), '');
    view.send({ type: 'refsData', refs: [{ kind: 'head', name: 'trunk', hash: 'abc1234' }], currentBranch: 'trunk', changeCount: 0, root: elsewhere });
    assert.deepEqual(tree(view), ['Branches', '✓trunk', 'Remotes', 'Tags', 'Stashes']);
    view.click('#refs .ref[data-name="trunk"]');
    assert.equal(view.sent.at(-1)?.root, elsewhere, 'stamped with the repository shown now');
    view.send({ type: 'error', message: 'ours', root: elsewhere });
    assert.equal(view.text('#error span'), 'ours');
    assert.deepEqual(view.errors, []);
  });

  test('marks a branch created from its menu once it is in the data, and opens the folders above it', async () => {
    const view = await withView();
    s.h.ui.inputAnswer = 'feat/new';
    view.rightClick('#refs .ref[data-name="main"]');
    choose(view, /^Create branch here/);
    await s.settle();
    assert.ok(s.h.t.git('branch', '--list', 'feat/new').trim(), 'the branch');
    const sel = view.$('#refs .ref.sel');
    assert.equal(sel.dataset.name, 'feat/new', 'marked in the view');
    assert.equal(view.$('#refs .frow[data-key="Branches/feat"]').parentElement?.classList.contains('collapsed'), false, 'its folder open');
    assert.equal(s.page.$('#refs .ref.sel').dataset.name, 'feat/new', 'and in the sidebar of the graph view');
    onlyAllowed(view);
    assert.deepEqual(view.errors, []);
  });

  test('while it can be seen, the graph view hides its own sidebar and its splitter; Local Changes and Commits are reached without it', async () => {
    s = new Scenario();
    const { t } = s.h;
    t.write('a.txt', 'one\n'); t.commit('first commit');
    t.write('new.txt', 'new\n');
    await s.h.repo.status();
    await s.open();
    // jsdom loads no style sheet of the page: the real main.css, put in by hand
    const withCss = () => {
      const style = s.page.document.createElement('style');
      style.textContent = readFileSync(path.join(__dirname, '..', '..', 'media', 'main.css'), 'utf8');
      s.page.document.head.append(style);
    };
    const display = (selector: string) => s.page.dom.window.getComputedStyle(s.page.$(selector)).display;
    withCss();
    assert.equal(display('#sidebar'), 'flex', 'the sidebar without the view');
    assert.notEqual(display('.splitter'), 'none');

    const view = await s.openRefs();
    assert.equal(s.page.document.body.classList.contains('refs-elsewhere'), true);
    assert.equal(display('#sidebar'), 'none', 'the sidebar while the view shows');
    assert.equal(display('.splitter'), 'none', 'its splitter');
    assert.equal(display('#center'), 'flex', 'the list and the details stay');
    assert.ok(s.page.$('#refs .ref[data-name="main"]'), 'the tree stays in the page');

    // The row of the local changes opens them; the entries of the view switch back and forth
    await s.click('.row[data-i="0"]');
    assert.equal(s.page.$('#changes-view').hidden, false, 'Local Changes from the row in the graph');
    view.click('.nav-item[data-view="graph"]');
    await s.settle();
    assert.equal(s.page.$('#graph-view').hidden, false, 'Commits from the view');
    view.click('.nav-item[data-view="changes"]');
    await s.settle();
    assert.equal(s.page.$('#changes-view').hidden, false, 'Local Changes from the view');

    // Loaded anew while the view shows: hidden again with its ready
    await s.reload();
    withCss();
    assert.equal(display('#sidebar'), 'none', 'the sidebar after a reload of the graph view');

    await s.closeRefs();
    assert.equal(s.page.document.body.classList.contains('refs-elsewhere'), false);
    assert.equal(display('#sidebar'), 'flex', 'the sidebar back once the view is gone');
    assert.notEqual(display('.splitter'), 'none');
    assert.deepEqual([...view.errors, ...s.page.errors], []);
  });
});
