import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { WebviewPage } from './dom';
import type { PullInfo, ToWebview } from '../window/protocol';

// The real main view in a DOM: the page and the scripts as the webview loads them, fed with the messages of the host.
// What the user sees (text, boxes, hidden or shown) and what the view posts back are checked here, without VS Code and without a picture.

const data = (over: Partial<Extract<ToWebview, { type: 'data' }>> = {}): ToWebview => ({
  type: 'data', commits: [], more: false, rows: [], refs: [], maxWidth: 0, staged: [], unstaged: [], changeCount: 0, currentBranch: 'main', ...over,
});

const HASH = 'a'.repeat(40);
const info = { hash: HASH, parents: [], author: 'Ada', email: 'ada@example.org', date: 1700000000, subject: 'Fix the thing' };
const withCommit = data({ commits: [info], rows: [{ col: 0, color: 0, segments: [], width: 1 }], head: HASH });
const answer: ToWebview = { type: 'details', details: { ...info, body: '', committer: 'Ada', committerDate: 1700000000, files: [{ status: 'M', path: 'src/a.ts' }] } };

/** The host's question of the pull dialog; `id` is that of the question. */
const pullInfo = (over: Partial<PullInfo> = {}, id = 5, update = false): ToWebview => ({
  type: 'ask', id,
  question: {
    kind: 'pull', ...(update && { update: true as const }),
    info: {
      remotes: [{ name: 'origin', branches: ['main'] }], remote: 'origin', branch: 'main', into: 'main',
      behind: 2, changes: 1, overwritten: ['a.txt'], reapplyConflicts: [], rebase: false, ...over,
    },
  },
});

let page: WebviewPage;
const open = () => { page = new WebviewPage(); page.send(data()); return page; };
afterEach(() => page?.close());

describe('the page starts', () => {
  test('all scripts load and the first data renders without a script error', () => {
    open();
    assert.deepEqual(page.errors, []);
  });
});

describe('the details panel', () => {
  test('is out of the way until a commit is chosen, comes with the commit and goes with the Hide button', () => {
    open();
    page.send(withCommit);
    assert.ok(page.$('#details').classList.contains('collapsed'), 'nothing chosen: only the list');

    page.click('.row');
    assert.deepEqual(page.sentOf('details'), [{ type: 'details', hash: HASH, stash: false }], 'the click asks the host');
    page.send(answer);
    assert.equal(page.$('#details').classList.contains('collapsed'), false);
    assert.match(page.text('#details'), /Fix the thing/);
    assert.match(page.text('#details'), /Ada <ada@example\.org>/);

    page.click('#details .dtoggle');
    assert.ok(page.$('#details').classList.contains('collapsed'), 'Hide leaves only the tabs');
    assert.deepEqual(page.errors, []);
  });
});

describe('the pull dialog', () => {
  test('says why a merge would be refused, and Pull sends the boxes as ticked', () => {
    open();
    page.send(pullInfo());
    assert.equal(page.$('#pulldlg').hidden, false);
    assert.equal(page.$<HTMLInputElement>('#pulldlg [data-pullopt="stash"]').checked, false, 'it never ticks a box itself');
    assert.match(page.text('#pulldlg .phint'), /a\.txt/, 'names the file that blocks the merge');

    page.$<HTMLInputElement>('#pulldlg [data-pullopt="stash"]').click();
    assert.equal(page.$<HTMLInputElement>('#pulldlg [data-pullopt="stash"]').checked, true);

    page.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(page.sentOf('answer'), [{ type: 'answer', id: 5, value: { pull: { remote: 'origin', branch: 'main', rebase: false, stash: true } } }]);
    assert.equal(page.$('#pulldlg').hidden, true, 'the dialog closes with the pull');
  });

  test('starts with what the user ticked last time', () => {
    open();
    page.send(pullInfo({ last: { rebase: true, stash: true } }));
    assert.equal(page.$<HTMLInputElement>('#pulldlg [data-pullopt="rebase"]').checked, true);
    assert.equal(page.$<HTMLInputElement>('#pulldlg [data-pullopt="stash"]').checked, true);
  });
});

describe('the pull dialog and the host that asks again', () => {
  const list = (id: string) => page.$<HTMLSelectElement>(`#${id}`);
  const two = { remotes: [{ name: 'origin', branches: ['main', 'dev'] }], behind: 0, changes: 0, overwritten: [] as string[] };

  test('another branch is an answer, the dialog waits with Pull off, and what the host asks next is shown with the boxes kept', () => {
    open();
    page.send(pullInfo(two));
    page.$<HTMLInputElement>('#pulldlg [data-pullopt="rebase"]').click();
    page.select('#pullbranch', 'dev');
    assert.deepEqual(page.sentOf('answer'), [{ type: 'answer', id: 5, value: { choose: { remote: 'origin', branch: 'dev' } } }]);
    assert.equal(page.$<HTMLButtonElement>('#pulldlg [data-pullact="pull"]').disabled, true);
    assert.match(page.text('#pulldlg'), /Loading/);

    page.send(pullInfo({ ...two, branch: 'dev', behind: 3 }, 6, true));
    assert.equal(page.$<HTMLButtonElement>('#pulldlg [data-pullact="pull"]').disabled, false);
    assert.match(page.text('#pulldlg'), /3 new commits since the last fetch/);
    assert.equal(page.$<HTMLInputElement>('#pulldlg [data-pullopt="rebase"]').checked, true, 'the box stays');
    assert.equal(list('pullbranch').value, 'dev');
    page.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(page.sentOf('answer').at(-1), { type: 'answer', id: 6, value: { pull: { remote: 'origin', branch: 'dev', rebase: true, stash: false } } }, 'answers the new question');
  });

  test('a second choice while the host reads the first is answered to the next question, and the answer to the first is not shown', () => {
    open();
    page.send(pullInfo(two));
    page.select('#pullbranch', 'dev');
    page.select('#pullbranch', 'main');
    assert.equal(page.sentOf('answer').length, 1, 'there is no question to answer until the host asks again');
    page.send(pullInfo({ ...two, branch: 'dev', behind: 9 }, 6, true));
    assert.deepEqual(page.sentOf('answer').at(-1), { type: 'answer', id: 6, value: { choose: { remote: 'origin', branch: 'main' } } });
    assert.doesNotMatch(page.text('#pulldlg'), /9 new commits/);
    assert.match(page.text('#pulldlg'), /Loading/);
    page.send(pullInfo({ ...two, branch: 'main', behind: 1 }, 7, true));
    assert.doesNotMatch(page.text('#pulldlg'), /Loading/);
    assert.match(page.text('#pulldlg'), /1 new commit since/);
  });

  test('a question again that nobody waits for is answered with nothing: the dialog was closed meanwhile', () => {
    open();
    page.send(pullInfo(two));
    page.select('#pullbranch', 'dev');
    page.click('#pulldlg [data-pullact="close"]');
    assert.equal(page.$('#pulldlg').hidden, true);
    page.send(pullInfo({ ...two, branch: 'dev' }, 6, true));
    assert.equal(page.$('#pulldlg').hidden, true, 'it does not open again');
    assert.deepEqual(page.sentOf('answer').at(-1), { type: 'answer', id: 6 }, 'cancelled, so the host stops');
  });

  test('a choice that could not be read leaves the dialog usable with Pull off until another is made', () => {
    open();
    page.send(pullInfo(two));
    page.select('#pullbranch', 'dev');
    page.send({ type: 'ask', id: 6, question: { kind: 'pull', update: true, info: { remotes: two.remotes, remote: 'origin', branch: 'dev', into: 'main', rebase: false, failed: true } } });
    assert.doesNotMatch(page.text('#pulldlg'), /Loading/);
    assert.equal(page.$<HTMLButtonElement>('#pulldlg [data-pullact="pull"]').disabled, true);
    page.select('#pullbranch', 'main');
    assert.deepEqual(page.sentOf('answer').at(-1), { type: 'answer', id: 6, value: { choose: { remote: 'origin', branch: 'main' } } });
  });

  test('another question takes the dialog\'s place (the host has given its question up), and a closed dialog cancels its question', () => {
    open();
    page.send(pullInfo(two));
    page.send({ type: 'ask', id: 6, question: { kind: 'buttons', message: 'Sure?', buttons: ['Yes'] } });
    assert.equal(page.$('#pulldlg').hidden, true);
    assert.equal(page.$('#askdlg').hidden, false);
    assert.deepEqual(page.sentOf('answer'), [{ type: 'answer', id: 5 }]);
  });

  test('what is shown does not claim to be current: the counts and "nothing new" say they are from the last fetch', () => {
    open();
    page.send(pullInfo({ behind: 0, changes: 0, overwritten: [] }));
    assert.match(page.text('#pulldlg .phint'), /as of the last fetch/);
    assert.doesNotMatch(page.text('#pulldlg'), /Already up to date/);
    assert.equal(page.$<HTMLButtonElement>('#pulldlg [data-pullact="pull"]').disabled, false, 'Pull stays on: it asks the server');
  });
});

describe('the conflict overlay', () => {
  test('lists the files and offers to resolve them', () => {
    open();
    page.send({ type: 'conflicts', files: ['a.txt', 'b.txt'], output: 'CONFLICT (content): Merge conflict in a.txt' });
    assert.equal(page.$('#conflictdlg').hidden, false);
    assert.match(page.text('#conflictdlg'), /a\.txt/);
    assert.match(page.text('#conflictdlg'), /b\.txt/);
  });
});
