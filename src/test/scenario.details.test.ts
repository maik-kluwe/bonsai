import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { Scenario } from './scenario';
import type { WebviewPage } from './dom';
import { png } from './png';
import { DETAILS_TO_HOST_TYPES } from '../window/protocol';

// README, "Follow the history": the details of a commit or stash in a tab of their own, which the user can move to
// another window. The tab is media/detailsview.js in jsdom; the scenario hands it what the controller sends a details
// tab, and runs only what such a tab may send.

let s: Scenario;
afterEach(() => s?.dispose());

const RED = png(2, 2, [255, 0, 0]);
const BLUE = png(3, 3, [0, 0, 255]);

/**
 * main: a commit with text, then one that changes a picture and a text, a merge of a branch, and a stash on top.
 * The graph view is open on the commit list.
 */
async function history() {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', 'one\ntwo\nthree\n'); t.write('logo.png', RED); t.commit('first commit');
  t.git('checkout', '-q', '-b', 'side');
  t.write('side.txt', 'side\n'); t.commit('side work');
  t.git('checkout', '-q', 'main');
  t.write('a.txt', 'one\nTWO\nthree\n'); t.write('logo.png', BLUE); t.commit('change pictures');
  t.git('merge', '--no-ff', '-q', '-m', 'merge side', 'side');
  t.write('a.txt', 'parked\n'); t.git('stash', 'push', '-q', '-m', 'parked');
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
}

const row = (text: string) => {
  const i = s.page.rows().findIndex(r => r.includes(text));
  assert.ok(i >= 0, `a row with ${text}`);
  return `.row[data-i="${i}"]`;
};
/** The file `name` in the pane of `page`. */
const file = (page: WebviewPage, name: string) => {
  const li = [...page.document.querySelectorAll<HTMLElement>('#details .file')].find(e => e.querySelector('.fname')?.textContent === name);
  assert.ok(li, `${name} in the pane`);
  return `#details .file[data-i="${li.dataset.i}"]`;
};
/** The pane below the tab row: what both pages draw with the same module. */
const pane = (page: WebviewPage) => page.$('#details .dpane').outerHTML;
const tabRow = (page: WebviewPage) => [...page.document.querySelectorAll('#details .dtabs [data-tab]')].map(b => `${b.textContent}${b.classList.contains('active') ? '*' : ''}`);
/** Everything the tab sent is something a details tab may send, and the host refused nothing. */
function onlyAllowed(view: WebviewPage) {
  assert.deepEqual(view.sent.map(m => m.type).filter(type => !DETAILS_TO_HOST_TYPES.includes(type)), []);
  assert.deepEqual(s.refused, []);
}

describe('the details in a tab of their own', () => {
  test('the button moves them into the tab, which follows the selection of the graph; the pane under the list only says so; Show here brings it back', async () => {
    await history();
    const { t } = s.h;
    await s.click(row('change pictures'));
    const graphPane = pane(s.page);

    await s.click('#details [data-ddetach]');
    assert.deepEqual(s.page.sentOf('openDetails'), [{ type: 'openDetails' }]);
    const view = s.details!;
    assert.ok(view, 'the tab opened');
    assert.equal(pane(view), graphPane, 'the same pane as under the list');
    assert.deepEqual(tabRow(view), ['Commit*', 'Changes']);
    assert.equal(view.document.querySelector('#details [data-ddetach], #details [data-dtoggle]'), null, 'no buttons of the graph view in the tab');

    // The graph view: only the tab row, with a note and a button back
    assert.ok(s.page.$('#details').classList.contains('collapsed'), 'the pane is folded');
    assert.ok(s.page.$('.hsplitter').classList.contains('off'), 'and its splitter');
    assert.match(s.page.text('#details .dnote'), /Shown in the tab "Bonsai: Details"/);
    // In a narrow graph the note stays on one line and is cut, the whole of it in the tooltip; the button always shows
    assert.equal(s.page.$('#details .dnote').title, 'Shown in the tab "Bonsai: Details"');
    assert.deepEqual([s.page.css('#details .dnote').whiteSpace, s.page.css('#details .dnote').textOverflow, s.page.css('#details .dnote').minWidth], ['nowrap', 'ellipsis', '0px']);
    assert.deepEqual([s.page.css('#details [data-dattach]').flexShrink, s.page.css('#details [data-dattach]').whiteSpace], ['0', 'nowrap'], '"Show here" keeps its size');
    assert.equal(s.page.document.querySelector('#details .dpane'), null);

    // Another commit in the graph: the tab asks for it, the graph does not
    const graphAsked = s.page.sentOf('details').length;
    await s.click(row('first commit'));
    assert.equal(s.page.sentOf('details').length, graphAsked, 'the graph asked for details');
    assert.equal(view.sentOf('details').at(-1)?.hash, t.git('rev-parse', 'main~2').trim());
    assert.match(view.text('#details .subject-l'), /first commit/);
    assert.equal(s.page.document.querySelector('#details .dpane'), null, 'still nothing under the list');

    // The row of Local Changes (reached with the arrow key): nothing to show in the tab
    s.h.t.write('new.txt', 'new\n');
    await s.click('#refresh');
    const worktree = Number(s.page.$('.row.worktree').dataset.i);
    await s.click(`.row[data-i="${worktree + 1}"]`);
    await s.key('#list', 'ArrowUp');
    assert.ok(s.page.$('.row.worktree').classList.contains('selected'), 'precondition: Local Changes selected');
    assert.deepEqual(s.page.sentOf('selection').at(-1), { type: 'selection', selection: null });
    assert.equal(view.document.querySelector('#details .dpane'), null, 'nothing in the tab');
    assert.match(view.text('#details .dnote'), /Select a commit/);

    // Show here: the tab goes, the pane under the list asks for the selected commit again and shows it
    await s.click(row('change pictures'));
    await s.click('#details [data-dattach]');
    assert.deepEqual(s.page.sentOf('closeDetails'), [{ type: 'closeDetails' }]);
    assert.equal(s.details, undefined, 'the tab closed');
    assert.equal(s.page.sentOf('details').at(-1)?.hash, t.git('rev-parse', 'main~1').trim(), 'asked again');
    assert.equal(pane(s.page), graphPane, 'the pane is back as it was');
    assert.ok(!s.page.$('#details').classList.contains('collapsed'));
    assert.ok(s.page.document.querySelector('#details [data-ddetach]'), 'the button to move it again');
    onlyAllowed(view);
    assert.deepEqual([...view.errors, ...s.page.errors], []);
  });

  test('draws a stash, a merge commit and a picture as the pane under the list does', async () => {
    await history();
    const cases: [string, string | undefined][] = [['parked', undefined], ['merge side', undefined], ['change pictures', 'logo.png']];
    for (const [text, picture] of cases) {
      await s.click(row(text));
      if (picture) {
        await s.click('#details .dtabs [data-tab="changes"]');
        await s.click(file(s.page, picture));
      }
      const graphPane = pane(s.page);
      const view = await s.openDetails();
      if (picture) {
        view.click('#details .dtabs [data-tab="changes"]');
        await s.settle();
        view.click(file(view, picture));
        await s.settle();
      }
      assert.equal(pane(view), graphPane, `${text}: the same HTML`);
      if (text === 'parked') assert.match(view.text('#details .kind'), /Stash · stash@\{0}/);
      if (text === 'merge side') assert.match(view.text('#details .ftitle'), /first parent/i);
      if (picture) assert.equal(view.document.querySelectorAll('.imgdiff img').length, 2, 'both pictures');
      onlyAllowed(view);
      assert.deepEqual(view.errors, []);
      await s.closeDetails();
      if (picture) await s.click('#details .dtabs [data-tab="commit"]');
    }
    assert.deepEqual(s.page.errors, []);
  });

  test('its own clicks: a file opens its diff (fileDiff), the menu opens the VS Code diff, the look is saved and follows the graph, a parent is selected in the graph', async () => {
    await history();
    const { t } = s.h;
    await s.click(row('change pictures'));
    await s.click('#details [data-ddetach]');
    const view = s.details!;
    const hash = t.git('rev-parse', 'main~1').trim();
    const parent = t.git('rev-parse', 'main~2').trim();

    view.click(file(view, 'a.txt'));
    await s.settle();
    assert.deepEqual(view.sentOf('fileDiff').at(-1), { type: 'fileDiff', hash, parent, status: 'M', path: 'a.txt' });
    assert.match(view.text('#details .inline-diff'), /TWO/, 'the diff under the file, in the tab');
    assert.equal(s.page.document.querySelector('.inline-diff'), null, 'nothing in the graph view');

    view.rightClick(file(view, 'a.txt'));
    const entries = [...view.document.querySelectorAll('#menu .mi')].map(e => e.textContent);
    assert.deepEqual(entries, ['Open in VS Code diff', 'Copy path']);
    view.click('#menu .mi[data-i="0"]');
    await s.settle();
    assert.deepEqual(view.sentOf('openDiff').at(-1), { type: 'openDiff', hash, parent, status: 'M', path: 'a.txt' });
    assert.ok(s.windowMessages.some(m => m.type === 'openDiff'), 'the host opens it');

    // The same menu by keyboard: arrows mark, Enter chooses, Escape closes
    const before = view.sentOf('copy').length;
    view.rightClick(file(view, 'a.txt'));
    view.key('#menu', 'ArrowDown');
    view.key('#menu', 'ArrowDown');
    assert.deepEqual([...view.document.querySelectorAll('#menu .mi.active')].map(e => e.textContent), ['Copy path']);
    view.key('#menu', 'Enter');
    assert.equal(view.$('#menu').hidden, true);
    assert.equal(view.sentOf('copy').length, before + 1, 'Copy path');
    view.rightClick(file(view, 'a.txt'));
    view.dom.window.dispatchEvent(new view.dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(view.$('#menu').hidden, true);

    // The look of the Changes tab: saved by the host, with a diff of more context
    view.click('#details .dtabs [data-tab="changes"]');
    await s.settle();
    view.click(file(view, 'a.txt'));
    await s.settle();
    view.click('#details .ctool button[data-look="moreCtx"]');
    await s.settle();
    assert.equal(view.sentOf('saveLook').at(-1)?.look.ctx, 5);
    assert.equal(s.look?.ctx, 5, 'kept by the host');
    assert.equal(view.sentOf('fileDiff').at(-1)?.context, 5, 'asked again with more context');

    // The graph view changes the look (in Local Changes): the tab follows
    s.h.t.write('a.txt', 'one\nlocal\nthree\n');
    await s.click('#refresh');
    await s.click('.nav-item[data-view="changes"]');
    await s.click('#unstaged li');
    await s.click('#diff button[data-look="wrap"]');
    assert.equal(view.$('#details .cbody').classList.contains('wrap'), true, 'the tab wraps as well');

    // A parent: selected in the graph view, and so shown in the tab
    view.click('#details .dtabs [data-tab="commit"]');
    await s.settle();
    view.click(`#details .hashlink[data-hash="${parent}"]`);
    await s.settle();
    assert.deepEqual(view.sentOf('reveal').at(-1), { type: 'reveal', target: { kind: 'commit', hash: parent } });
    assert.match(s.page.text('.row.selected'), /first commit/, 'selected in the graph');
    assert.match(view.text('#details .subject-l'), /first commit/, 'shown in the tab');
    onlyAllowed(view);
    assert.deepEqual([...view.errors, ...s.page.errors], []);
  });

  test('loaded anew (moved to another window) it shows the same commit on the same tab, asked for once', async () => {
    await history();
    await s.click(row('change pictures'));
    let view = await s.openDetails();
    view.click('#details .dtabs [data-tab="changes"]');
    await s.settle();
    const before = pane(view);
    const saved = view.state;

    view = await s.openDetails(saved);
    assert.equal(view.sentOf('details').length, 1, 'one request');
    assert.deepEqual(tabRow(view), ['Commit', 'Changes*']);
    assert.equal(pane(view), before);
    assert.deepEqual(view.errors, []);
  });
});
