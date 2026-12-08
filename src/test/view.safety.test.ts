import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { Scenario } from './scenario';
import { lines } from './helpers';

// The view (media/) at its edges: keyboard and focus, answers of the host that fail, names with a slash.

let s: Scenario;
const extra: string[] = [];
afterEach(() => {
  s?.dispose();
  for (const d of extra.splice(0)) rmSync(d, { recursive: true, force: true });
});

const row = (text: string) => s.page.rows().findIndex(r => r.includes(text));
const q = (sel: string) => s.page.document.querySelector<HTMLElement>(sel);
const active = () => s.page.document.activeElement as HTMLElement | null;

/** Three commits on main, a clean working tree. */
async function threeCommits() {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', lines(30)); t.commit('alpha first');
  t.write('b.txt', 'b\n'); t.commit('beta second');
  t.write('c.txt', 'c\n'); t.commit('gamma third');
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
}

/** main and topic change line 5 of a.txt differently; merged, the conflict file is open in Local Changes. */
async function conflictOpen(n = 10) {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', lines(n)); t.commit('base');
  t.git('checkout', '-q', '-b', 'topic');
  const topic = lines(n).split('\n'); topic[4] = 'topic five'; t.write('a.txt', topic.join('\n')); t.commit('topic edits');
  t.git('checkout', '-q', 'main');
  const main = lines(n).split('\n'); main[4] = 'main five'; t.write('a.txt', main.join('\n')); t.commit('main edits');
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
  await s.rightClickAndChoose('#refs .ref[data-name="topic"]', /^Merge into/);
  await s.click('#conflictdlg [data-cact="close"]');
  await s.click('#mergebar button[data-merge="resolve"]');
  await s.click('#unstaged li');
  assert.ok(q('#diff [data-file="merge"]'), 'precondition: the conflict card offers Merge');
}

describe('Shift+Enter in the filter without a selection', () => {
  test('finds the only match (the oldest commit) and throws nothing', async () => {
    await threeCommits();
    assert.equal(s.page.document.querySelectorAll('.row.selected').length, 0, 'precondition: nothing selected');
    await s.type('#filter', 'alpha');
    await s.key('#filter', 'Enter', { shiftKey: true });
    assert.deepEqual(s.page.errors, []);
    assert.equal(q('.row.selected')?.dataset.i, String(row('alpha first')), 'the match is selected');
  });
});

describe('the merge dialog and the keyboard', () => {
  test('opening it moves the focus into it', async () => {
    await conflictOpen();
    s.page.$('#diff [data-file="merge"]').focus(); // a browser focuses a clicked button; jsdom does not
    await s.click('#diff [data-file="merge"]');
    assert.ok(q('#mergedlg #mres'), 'precondition: the dialog is built');
    assert.ok(s.page.$('#mergedlg').contains(active()), `focus is on ${active()?.outerHTML.slice(0, 80)}`);
  });

  test('Enter after ticking a side does not open the dialog anew, the ticks stay', async () => {
    await conflictOpen();
    s.page.$('#diff [data-file="merge"]').focus();
    await s.click('#diff [data-file="merge"]');
    await s.click('#mergedlg [data-ci="0"][data-side="theirs"]');
    assert.equal(s.page.$<HTMLInputElement>('#mergedlg [data-ci="0"][data-side="theirs"]').checked, true, 'precondition: ticked');
    // Enter on a focused button clicks it; jsdom does not do that on its own. The click on the checkbox moved no focus in jsdom,
    // so the element that has it is the one a browser would have after the opening click.
    const focused = active();
    if (focused && focused.tagName === 'BUTTON' && !s.page.$('#mergedlg').contains(focused)) { focused.click(); await s.open(); }
    assert.equal(s.page.$<HTMLInputElement>('#mergedlg [data-ci="0"][data-side="theirs"]').checked, true, 'the tick is still there');
  });
});

describe('Push with a detached HEAD', () => {
  test('the branch the dialog shows is the one Push pushes', async () => {
    s = new Scenario().withServer();
    const { t, repo } = s.h;
    t.git('checkout', '-q', '--detach');
    // vscode.git reports a detached HEAD without a name (getHEAD: name undefined); the fake says "HEAD"
    const status = repo.status.bind(repo);
    repo.status = async () => { await status(); if (repo.state.HEAD?.name === 'HEAD') repo.state.HEAD = { name: undefined }; };
    await repo.status();
    await s.open();
    await s.click('#refresh');
    await s.click('[data-action="push"]');
    const shown = s.page.$<HTMLSelectElement>('#pbranch').value;
    const pushBtn = s.page.$<HTMLButtonElement>('#pushdlg [data-pact="push"]');
    assert.equal(shown, 'main', 'precondition: the box shows main');
    assert.equal(pushBtn.disabled, false, 'Push is enabled for the branch on screen');
  });
});

describe('the Changes tab of the details after the look changed in Local Changes', () => {
  test('shows the diff with the context the toolbar now says', async () => {
    s = new Scenario();
    const { t } = s.h;
    t.write('a.txt', lines(30)); t.write('b.txt', lines(30)); t.commit('base');
    const edit = lines(30).split('\n'); edit[14] = 'fifteen'; t.write('a.txt', edit.join('\n')); t.commit('edit a');
    t.write('b.txt', lines(30).replace('15\n', 'local\n'));
    await s.h.repo.status();
    await s.open();
    await s.click('#refresh');

    await s.click(`.row[data-i="${row('edit a')}"]`);
    await s.click('.dtabs button[data-tab="changes"]');
    const before = s.page.document.querySelectorAll('#details .cbody tr').length;
    assert.ok(before > 0, 'precondition: the diff of a.txt is shown');

    await s.click('.nav-item[data-view="changes"]');
    await s.click('#unstaged li');
    await s.click('#diff button[data-look="moreCtx"]'); // 3 -> 5 lines of context
    await s.click('.nav-item[data-view="graph"]');
    await s.click('#details .files .file'); // pick a.txt again
    const after = s.page.document.querySelectorAll('#details .cbody tr').length;
    const asked = s.page.sentOf('fileDiff').map(m => (m as { context?: number }).context);
    assert.ok(after > before, `the diff has more context now (rows ${before} -> ${after}; fileDiff contexts asked: ${asked})`);
  });
});

describe('an answer of the host that fails', () => {
  test('details of a commit that is gone: the pane does not stay dimmed', async () => {
    await threeCommits();
    const { t } = s.h;
    await s.click(`.row[data-i="${row('beta second')}"]`);
    assert.match(s.page.$('#details').textContent ?? '', /beta second/, 'precondition: another commit is shown');
    // The view still shows "gamma third"; in a terminal it is amended and the old object is pruned
    t.git('commit', '-q', '--amend', '-m', 'gamma amended');
    t.git('reflog', 'expire', '--expire=now', '--all');
    t.git('gc', '-q', '--prune=now');
    await s.click(`.row[data-i="${row('gamma third')}"]`);
    assert.equal(s.h.ui.errors.length, 1, `precondition: the host failed (${s.h.ui.errors})`);
    assert.ok(!s.page.$('#details').classList.contains('pending'), 'the details pane is not left waiting');
    assert.doesNotMatch(s.page.$('#details').textContent ?? '', /beta second/, 'nor does it show the commit chosen before');
  });

  test('another read that fails meanwhile does not lose the commit being loaded', async () => {
    await threeCommits();
    s.page.click(`.row[data-i="${row('beta second')}"]`);
    s.page.send({ type: 'error', message: 'something else failed' }); // before the answer to the click arrives
    await s.settle();
    assert.match(s.page.$('#details').textContent ?? '', /beta second/);
  });

  test('mergeInputs: the loading window has a close button, and a failure does not leave it stuck', async () => {
    await conflictOpen();
    s.page.click('#diff [data-file="merge"]'); // no settle: the window while it loads
    assert.ok(q('#mergedlg .mload'), 'precondition: loading');
    const closeWhileLoading = !!q('#mergedlg [data-mact="close"]');
    await s.open();
    await s.click('#mergedlg [data-mact="close"]');

    s.h.svc.mergeInputs = async () => { throw new Error('boom'); };
    await s.click('#diff [data-file="merge"]');
    assert.deepEqual(s.h.ui.errors, ['boom'], 'precondition: the host failed');
    const stuck = !s.page.$('#mergedlg').hidden && !q('#mergedlg [data-mact="close"]');
    assert.deepEqual({ closeWhileLoading, stuckAfterFailure: stuck }, { closeWhileLoading: true, stuckAfterFailure: false },
      'a close button while loading; after the failure the window is closed or can be closed with the mouse');
  });
});

describe('the error line', () => {
  test('can be closed by the user', async () => {
    await conflictOpen(6000); // over 5000 lines: the merge dialog refuses and says so in #error
    await s.click('#diff [data-file="merge"]');
    assert.equal(s.page.$('#error').hidden, false, 'precondition: the error is shown');
    await s.click('#error');
    if (!s.page.$('#error').hidden) await s.key('#error', 'Escape');
    const button = q('#error button');
    if (button && !s.page.$('#error').hidden) await s.click('#error button');
    assert.equal(s.page.$('#error').hidden, true, 'a click, Escape or a close button hides it');
  });
});

describe('Enter in the filter while Local Changes is shown', () => {
  test('does not select a commit the user cannot see', async () => {
    await threeCommits();
    s.h.t.write('a.txt', 'local\n');
    await s.click('#refresh');
    await s.click('.nav-item[data-view="changes"]');
    const detailsBefore = s.page.sentOf('details').length;
    await s.type('#filter', 'beta');
    // The row of the local changes always counts as a match, so the first Enter lands there; the second on "beta second"
    await s.key('#filter', 'Enter');
    await s.key('#filter', 'Enter');
    const graphShown = !s.page.$('#graph-view').hidden;
    assert.ok(graphShown || s.page.sentOf('details').length === detailsBefore,
      `either the graph is shown with the match, or nothing is selected (graph shown: ${graphShown}, details asked: ${s.page.sentOf('details').length - detailsBefore})`);
  });
});

describe('a remote whose name has a slash', () => {
  test('double-clicking its branch checks out the local branch of the same name', async () => {
    s = new Scenario();
    const { t } = s.h;
    const server = mkdtempSync(path.join(tmpdir(), 'bonsai-slash-'));
    extra.push(server);
    execFileSync('git', ['-C', server, 'init', '-q', '--bare', '-b', 'main']);
    t.write('a.txt', 'a\n'); t.commit('base');
    t.git('remote', 'add', 'up/stream', server);
    t.git('checkout', '-q', '-b', 'feature'); t.write('f.txt', 'f\n'); t.commit('feature work');
    t.git('push', '-q', 'up/stream', 'main', 'feature');
    t.git('checkout', '-q', 'main');
    t.git('branch', '-q', '-D', 'feature');
    t.git('fetch', '-q', 'up/stream');
    s.h.repo.state.remotes = [{ name: 'up/stream' }];
    await s.h.repo.status();
    await s.open();
    await s.click('#refresh');
    await s.type('#ref-filter', 'feature'); // opens every folder
    const li = s.page.$('#refs .ref[data-name="up/stream/feature"]');
    li.dispatchEvent(new s.page.dom.window.MouseEvent('dblclick', { bubbles: true }));
    await s.open();
    const sent = s.page.sentOf('checkout').map(m => m.ref);
    assert.equal(t.git('branch', '--show-current').trim(), 'feature', `checkout asked for ${sent}; errors: ${s.h.ui.errors}`);
  });
});

describe('one diff per selection in Local Changes', () => {
  test('a click and an arrow key each ask for the diff once', async () => {
    await threeCommits();
    s.h.t.write('a.txt', 'local a\n');
    s.h.t.write('b.txt', 'local b\n');
    await s.click('#refresh');
    await s.click('.nav-item[data-view="changes"]');
    const n0 = s.page.sentOf('loadDiff').length;
    await s.click('#unstaged li[data-i="0"]');
    const n1 = s.page.sentOf('loadDiff').length;
    await s.key('#unstaged', 'ArrowDown');
    const n2 = s.page.sentOf('loadDiff').length;
    assert.deepEqual([n1 - n0, n2 - n1], [1, 1], 'loadDiff messages for one click, for one arrow key');
  });
});

describe('the branch box of the push dialog', () => {
  test('keeps the focus when another branch is chosen', async () => {
    s = new Scenario().withServer();
    s.h.t.git('branch', 'feature');
    await s.h.repo.status();
    await s.open();
    await s.click('#refresh');
    await s.click('[data-action="push"]');
    const box = s.page.$<HTMLSelectElement>('#pbranch');
    box.focus();
    box.value = 'feature';
    box.dispatchEvent(new s.page.dom.window.Event('change', { bubbles: true }));
    assert.equal(s.page.$<HTMLSelectElement>('#pbranch').value, 'feature', 'precondition: the branch is chosen');
    assert.equal(active()?.id, 'pbranch', `focus is on ${active()?.tagName}`);
  });
});

describe('the fold button of the details pane', () => {
  test('its aria-label follows its title', async () => {
    await threeCommits();
    await s.click(`.row[data-i="${row('beta second')}"]`);
    const before = s.page.$('#details .dtoggle');
    assert.equal(before.getAttribute('aria-label'), before.getAttribute('title'), 'precondition: equal when drawn');
    const drawn = before.getAttribute('title'); // read now: the same button may be changed in place
    await s.click('#details .dtoggle');
    const after = s.page.$('#details .dtoggle');
    assert.notEqual(after.getAttribute('title'), drawn, 'precondition: the title changed');
    assert.equal(after.getAttribute('aria-label'), after.getAttribute('title'));
  });
});

describe('Escape while the Activity popup and a window are open', () => {
  test('closes one of them, not both', async () => {
    await threeCommits();
    await s.click('#activity');
    assert.equal(s.page.$('#activity-pop').hidden, false, 'precondition: the popup is open');
    s.page.send({ type: 'conflicts', files: ['a.txt'], output: 'CONFLICT' }); // e.g. a long merge ends while the popup is open
    assert.equal(s.page.$('#conflictdlg').hidden, false, 'precondition: the window is open');
    await s.key('body', 'Escape');
    const open = [!s.page.$('#activity-pop').hidden, !s.page.$('#conflictdlg').hidden].filter(Boolean).length;
    assert.equal(open, 1, 'one of the two is still open');
  });
});
