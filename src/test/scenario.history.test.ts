import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { spawnSync } from 'child_process';
import { Scenario } from './scenario';
import { WebviewPage } from './dom';
import type { RevealTarget } from '../window/protocol';

// README, "Follow the history": the graph with every kind of ref, the details of a commit, the filter and the sidebar.

let s: Scenario;
afterEach(() => s?.dispose());

/** main with a tag and a stash on it, and a branch feature/login that forked off earlier. */
async function repoWithEverything(opts: { logLimit?: number } = {}) {
  s = new Scenario(opts);
  const { t } = s.h;
  t.write('a.txt', 'one\n'); t.commit('first commit');
  t.git('checkout', '-q', '-b', 'feature/login');
  t.write('b.txt', 'login\n'); t.commit('add login');
  t.git('checkout', '-q', 'main');
  t.write('c.txt', 'more\n'); t.commit('main moves on');
  t.git('tag', 'v1.0');
  t.write('a.txt', 'changed\n'); t.git('stash', 'push', '-q', '-m', 'parked');
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
}

const row = (text: string) => s.page.rows().findIndex(r => r.includes(text));
const dimmed = () => [...s.page.document.querySelectorAll('.row.dim')].map(r => r.textContent ?? '');

describe('the graph and the sidebar show every kind of ref', () => {
  test('stash, tag, branches and the current branch are in the graph; the sidebar lists them as folders', async () => {
    await repoWithEverything();
    const rows = s.page.rows();
    assert.equal(rows.length, 4, 'three commits and the stash');
    assert.match(rows[0], /stash@\{0}.*parked/, 'a stash sits in the graph on the commit it was made on');
    assert.match(rows[1], /✓ ?main.*v1\.0.*main moves on/, 'the current branch is ticked, the tag is on its commit');
    assert.match(rows[2], /feature\/login.*add login/);
    // A long row of refs is cut at the right edge of its box: the tooltip of the box names them all
    const refsOf = (i: number) => s.page.$(`.row[data-i="${i}"] .subject .refs`);
    assert.equal(refsOf(1).title, 'main\nv1.0');
    assert.equal(refsOf(1).querySelectorAll('.badge-ref').length, 2, 'the badges sit in it');
    assert.deepEqual([s.page.css('.row .refs').overflow, s.page.css('.row .refs').flexShrink, s.page.css('.row .refs').maxWidth], ['hidden', '0', 'calc(100% - 60px)'],
      'the box clips and leaves the message some room');
    assert.equal(s.page.document.querySelector('.row[data-i="3"] .subject .refs'), null, 'a commit without refs has no box');

    const side = [...s.page.document.querySelectorAll('#refs .gtitle, #refs .frow, #refs .ref')].map(e => (e.textContent ?? '').trim());
    assert.deepEqual(side, ['Branches', 'feature', 'login', '✓main', 'Remotes', 'Tags', 'v1.0', 'Stashes', 'parked'],
      'feature/login sits inside the folder feature');
    assert.deepEqual(s.page.errors, []);
  });

  test('the box above the sidebar narrows it down', async () => {
    await repoWithEverything();
    await s.type('#ref-filter', 'login');
    const side = [...s.page.document.querySelectorAll('#refs .gtitle, #refs .ref')].map(e => (e.textContent ?? '').trim());
    assert.deepEqual(side, ['Branches', 'login']);
  });
});

describe('the folders of the current branch', () => {
  test('open on the way to it, a folder the user closed stays closed, and a checkout opens the way to the new one', async () => {
    s = new Scenario();
    const { t } = s.h;
    t.write('a.txt', 'one\n'); t.commit('first commit');
    t.git('branch', 'fix/y');
    t.git('checkout', '-q', '-b', 'feat/x');
    await s.h.repo.status();
    await s.open();
    await s.click('#refresh');
    const open = (key: string) => !s.page.$(`#refs .frow[data-key="${key}"]`).parentElement?.classList.contains('collapsed');
    assert.deepEqual([open('Branches/feat'), open('Branches/fix')], [true, false], 'only the way to feat/x is open');

    await s.click('#refs .frow[data-key="Branches/feat"]');
    await s.click('#refresh');
    assert.equal(open('Branches/feat'), false, 'closed by hand, it stays closed on a refresh');

    s.page.$('#refs .ref[data-name="fix/y"]').dispatchEvent(new s.page.dom.window.MouseEvent('dblclick', { bubbles: true }));
    await s.settle();
    assert.equal(s.h.t.git('branch', '--show-current').trim(), 'fix/y');
    assert.deepEqual([open('Branches/feat'), open('Branches/fix')], [false, true], 'the checkout opens the way to fix/y');
    assert.deepEqual(s.page.errors, []);
  });
});

describe('a remote on a known service', () => {
  test('its branches carry the mark of the service instead of the cloud, the others keep the cloud', async () => {
    await repoWithEverything();
    const { t } = s.h;
    for (const remote of ['origin', 'other']) t.git('update-ref', `refs/remotes/${remote}/main`, 'main');
    s.h.repo.state.remotes = [{ name: 'origin', fetchUrl: 'git@github.com:o/r.git' }, { name: 'other', fetchUrl: 'https://example.com/r.git' }];
    await s.click('#refresh');
    const viewBox = (name: string) => s.page.$(`.badge-ref[data-name="${name}"] svg`).getAttribute('viewBox');
    assert.equal(viewBox('origin/main'), '0 0 24 24', 'the logo');
    assert.equal(viewBox('other/main'), '0 0 16 16', 'the cloud');
    assert.deepEqual(s.page.errors, []);
  });
});

describe('a commit', () => {
  test('shows its changed files and its message when clicked', async () => {
    await repoWithEverything();
    await s.click(`.row[data-i="${row('add login')}"]`);
    assert.match(s.page.text('#details'), /add login/);
    assert.match(s.page.text('#details'), /Test <test@example\.com>/);
    assert.match(s.page.text('#details'), /b\.txt/, 'the file the commit adds');
    assert.equal(s.page.$('#details').classList.contains('collapsed'), false);
  });
});

describe('a reload of the page, as when the tab moves to another window', () => {
  test('brings back the filter, the selected commit and the draft of the message; the host keeps the rest', async () => {
    await repoWithEverything();
    await s.click(`.row[data-i="${row('add login')}"]`);
    await s.type('#filter', 'login');
    await s.type('#c-subject', 'wip subject');
    await s.type('#c-body', 'body text');
    s.page.sent.length = 0;

    await s.reload();
    assert.equal(s.page.$<HTMLInputElement>('#filter').value, 'login');
    assert.equal(dimmed().length, 3, 'the filter works again');
    assert.match(s.page.document.querySelector('.row.selected')?.textContent ?? '', /add login/, 'the same commit is selected');
    assert.equal(s.page.sentOf('details').at(-1)?.hash, s.h.t.git('rev-parse', 'feature/login').trim(), 'and its details are asked for');
    assert.equal(s.page.$<HTMLInputElement>('#c-subject').value, 'wip subject');
    assert.equal(s.page.$<HTMLTextAreaElement>('#c-body').value, 'body text');
    assert.deepEqual(s.page.errors, []);
  });

  test('stays on the tab it was on, and a message that was committed is not brought back', async () => {
    await repoWithEverything();
    await s.click('.nav-item[data-view="changes"]');
    await s.type('#c-subject', 'done soon');
    s.page.send({ type: 'committed' });
    await s.reload();
    assert.equal(s.page.$('#changes-view').hidden, false, 'Local Changes again');
    assert.equal(s.page.$('#graph-view').hidden, true);
    assert.equal(s.page.$<HTMLInputElement>('#c-subject').value, '', 'the draft is gone with the commit');
  });
});

describe('a reveal from a list of the refs', () => {
  const hash = (ref: string) => s.h.t.git('rev-parse', ref).trim();
  const selectedRow = () => s.page.document.querySelector('.row.selected')?.textContent ?? '';
  /** The host forwards what a list of the refs asked for; the view's requests that follow are answered. */
  const reveal = async (target: RevealTarget) => { s.page.send({ type: 'reveal', target, root: s.h.t.dir }); await s.settle(); };

  test('selects the commit of the ref as a click in the sidebar does, and switches between Local Changes and the commits', async () => {
    await repoWithEverything();
    await s.click('.nav-item[data-view="changes"]');
    await reveal({ kind: 'ref', refKind: 'head', name: 'feature/login', hash: hash('feature/login') });
    assert.equal(s.page.$('#graph-view').hidden, false, 'the commit list is shown');
    assert.match(selectedRow(), /add login/);
    assert.equal(s.page.sentOf('details').at(-1)?.hash, hash('feature/login'), 'its details are asked for');
    assert.equal(s.page.$('#refs .ref.sel').dataset.name, 'feature/login', 'marked in the sidebar');

    await reveal({ kind: 'ref', refKind: 'tag', name: 'v1.0', hash: hash('v1.0') });
    assert.match(selectedRow(), /main moves on/, 'the commit of the tag');
    await reveal({ kind: 'ref', refKind: 'stash', name: 'parked', hash: hash('stash@{0}') });
    assert.match(selectedRow(), /parked/, 'the stash row');

    await reveal({ kind: 'view', view: 'changes' });
    assert.equal(s.page.$('#changes-view').hidden, false, 'Local Changes');
    assert.equal(s.page.$('#graph-view').hidden, true);
    assert.ok(s.page.$('.nav-item[data-view="changes"]').classList.contains('active'));
    await reveal({ kind: 'view', view: 'graph' });
    assert.equal(s.page.$('#graph-view').hidden, false, 'the commits again');
    assert.deepEqual(s.page.errors, []);
  });

  test('that arrives before the first data packet waits for it', async () => {
    await repoWithEverything();
    const packet = s.h.posted.filter(m => m.type === 'data').at(-1)!;
    const page = new WebviewPage(() => {});
    try {
      page.send({ type: 'repos', repos: [{ root: s.h.t.dir, name: 'r' }], selected: s.h.t.dir });
      page.send({ type: 'reveal', target: { kind: 'ref', refKind: 'head', name: 'feature/login', hash: hash('feature/login') }, root: s.h.t.dir });
      assert.equal(page.document.querySelector('.row.selected'), null, 'nothing to select yet');
      page.send({ ...packet, root: s.h.t.dir });
      assert.match(page.document.querySelector('.row.selected')?.textContent ?? '', /add login/, 'selected with the data');
      page.send({ ...packet, root: s.h.t.dir });
      page.send({ type: 'reveal', target: { kind: 'view', view: 'changes' }, root: s.h.t.dir });
      assert.equal(page.$('#changes-view').hidden, false, 'with data there, at once');
      assert.deepEqual(page.errors, []);
    } finally {
      page.close();
    }
  });
});

describe('a double click on a commit', () => {
  test('checks out the branch that points at it, and does nothing on the checked-out one or a stash', async () => {
    await repoWithEverything();
    const branch = () => s.h.t.git('branch', '--show-current').trim();
    await s.click(`.row[data-i="${row('main moves on')}"]`, { detail: 2 });
    await s.click(`.row[data-i="${row('parked')}"]`, { detail: 2 });
    assert.deepEqual(s.page.sentOf('checkout'), [], 'main is checked out already, a stash is no branch');

    await s.click(`.row[data-i="${row('add login')}"]`, { detail: 2 });
    assert.deepEqual(s.page.sentOf('checkout'), [{ type: 'checkout', ref: 'feature/login' }]);
    assert.equal(branch(), 'feature/login');
    assert.deepEqual(s.page.errors, []);
  });

  test('a commit without a branch stays as it is: a detached HEAD is entered on purpose, from the menu', async () => {
    await repoWithEverything();
    await s.click(`.row[data-i="${row('first commit')}"]`, { detail: 2 });
    assert.deepEqual(s.page.sentOf('checkout'), []);
  });
});

describe('the filter box', () => {
  test('dims what does not match the message, the author or the hash, and Enter jumps to the next match', async () => {
    await repoWithEverything();
    await s.type('#filter', 'login');
    assert.equal(dimmed().length, 3, 'only "add login" stays lit');
    assert.ok(!dimmed().some(r => r.includes('add login')));

    await s.type('#filter', '');
    assert.equal(dimmed().length, 0);

    const hash = s.h.t.git('rev-parse', '--short=7', 'feature/login').trim();
    await s.type('#filter', hash);
    assert.deepEqual(s.page.rows().filter((_, i) => !s.page.document.querySelectorAll('.row')[i].classList.contains('dim')).length, 1, 'by hash');

    await s.type('#filter', 'first');
    await s.key('#filter', 'Enter');
    assert.equal(s.page.sentOf('details').at(-1)?.hash, s.h.t.git('rev-list', '--max-parents=0', 'HEAD').trim(), 'Enter selects the match and asks for its details');
    assert.ok(s.page.$(`.row[data-i="${row('first commit')}"]`).classList.contains('selected'));
  });

  test('loads older commits while you search for one that is not in the list yet', async () => {
    s = new Scenario({ logLimit: 80 });
    // 150 commits in one go (git fast-import); the view only fetches more when it gets within 40 rows of the end
    const stream = Array.from({ length: 150 }, (_, i) => [
      'commit refs/heads/main', `committer T <t@example.com> ${1_700_000_000 + i * 60} +0000`,
      `data ${`commit number ${i + 1}`.length}`, `commit number ${i + 1}`,
      'M 644 inline f.txt', `data ${String(i).length}`, String(i),
    ].join('\n')).join('\n') + '\n';
    const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd: s.h.t.dir, input: stream });
    assert.equal(imported.status, 0, String(imported.stderr));
    s.h.t.git('reset', '-q', '--hard');
    await s.h.repo.status();
    await s.open();
    await s.click('#refresh');
    assert.equal(s.page.sentOf('loadMore').length, 0, 'the first page is enough for the window');
    assert.equal(s.limit, 80);
    assert.ok(!s.page.rows().some(r => r.includes('commit number 1 ')), 'the oldest commit is not loaded');

    await s.type('#filter', 'number 1');
    assert.ok(s.page.sentOf('loadMore').length > 0, 'the view asks for more as soon as a filter is set');
    const data = s.h.posted.filter(m => m.type === 'data').at(-1);
    assert.ok(data?.type === 'data' && data.commits.length === 150 && !data.more, 'and goes on until the whole history is there');
  });
});
