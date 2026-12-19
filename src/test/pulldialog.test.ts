import { describe, test } from 'node:test';
import { strict as assert } from 'assert';

const { createPullDialog, needsStash, fileList }: { createPullDialog(deps: any): any; needsStash(i: any, rebase: boolean): boolean; fileList(f: string[], max?: number): string } =
  require('../../media/pulldialog.js');
const { esc }: { esc(s: string): string } = require('../../media/diffhtml.js');

const info = (over: object = {}) => ({
  remotes: [{ name: 'origin', branches: ['main', 'dev'] }, { name: 'up/stream', branches: ['dev'] }], remote: 'origin', branch: 'main', into: 'main',
  behind: 2, changes: 0, overwritten: [] as string[], reapplyConflicts: [] as string[], rebase: false, ...over,
});

function setup(over: object = {}) {
  const sent: any[] = [];
  const t = (k: string, ...a: unknown[]) => `${k}${a.length ? `(${a.join(',')})` : ''}`;
  const dialog = createPullDialog({ t, esc, post: (m: any) => sent.push(m) });
  dialog.open(1, info(over));
  return { dialog, sent };
}
const checked = (html: string, name: string) => new RegExp(`data-pullopt="${name}" checked`).test(html);

describe('when Git needs the local changes out of the way', () => {
  test('a merge is refused for files the incoming commits change; a rebase for any local change; nothing new, nothing to refuse', () => {
    assert.equal(needsStash(info({ changes: 1, overwritten: ['a.txt'] }), false), true);
    assert.equal(needsStash(info({ changes: 1 }), false), false, 'other files: the merge goes through');
    assert.equal(needsStash(info({ changes: 1 }), true), true);
    assert.equal(needsStash(info({ changes: 0 }), true), false);
    assert.equal(needsStash(info({ changes: 1, overwritten: ['a.txt'], behind: 0 }), false), false);
  });

  test('a long list of files is cut', () => {
    assert.equal(fileList(['a', 'b']), 'a, b');
    assert.equal(fileList(['a', 'b', 'c', 'd', 'e', 'f']), 'a, b, c, d +2');
  });
});

describe('pull dialog', () => {
  test('no box is ticked on its own, not even when the pull could not run without it: the hint says so instead', () => {
    const { dialog } = setup({ changes: 2, overwritten: ['a.txt'], reapplyConflicts: [] });
    assert.equal(checked(dialog.html(), 'stash'), false);
    assert.deepEqual(dialog.hint(), { kind: 'warn', text: 'pullBlockedMerge(a.txt)' });
    dialog.setOption('rebase', true);
    assert.equal(dialog.options.stash, false, 'switching to rebase leaves the stash box alone, too');
    assert.deepEqual(dialog.hint(), { kind: 'warn', text: 'pullBlockedRebase' });
  });

  test('with the stash box ticked the hint turns to the way back: clean, or the files that would conflict', () => {
    const clean = setup({ changes: 1, overwritten: ['a.txt'], reapplyConflicts: [] }).dialog;
    clean.setOption('stash', true);
    assert.deepEqual(clean.hint(), { kind: 'info', text: 'pullReapplyClean' });

    const conflicting = setup({ changes: 1, overwritten: ['a.txt'], reapplyConflicts: ['a.txt'] }).dialog;
    conflicting.setOption('stash', true);
    assert.deepEqual(conflicting.hint(), { kind: 'warn', text: 'pullReapplyConflicts(a.txt)' });
  });

  test('without a prediction there is nothing to say about the way back', () => {
    const { dialog } = setup({ changes: 1, overwritten: ['a.txt'], reapplyConflicts: undefined, last: { rebase: false, stash: true } });
    assert.equal(dialog.hint(), null);
  });

  test('nothing new as of the last fetch: say so as that, not as "up to date", whatever else is open', () => {
    const { dialog } = setup({ behind: 0, changes: 1, overwritten: ['a.txt'] });
    assert.deepEqual(dialog.hint(), { kind: 'info', text: 'pullUpToDate' });
  });

  test('a closed dialog sends nothing and draws nothing', () => {
    const { dialog, sent } = setup();
    dialog.close();
    sent.length = 0;
    assert.equal(dialog.pull(), false);
    assert.equal(dialog.html(), '');
    assert.deepEqual(sent, []);
  });

  test('names from the repository cannot break the page', () => {
    const html = setup({ remotes: [{ name: 'origin', branches: ['<b>x</b>'] }], branch: '<b>x</b>', into: 'a"b' }).dialog.html();
    assert.doesNotMatch(html, /<b>x<\/b>/);
    assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  });
});

describe('where the pull dialog pulls from', () => {
  /** The host's question again, for the choice that was answered. */
  const update = (over: object = {}) => info(over);
  const answer = (value?: object, id = 1) => ({ type: 'answer', id, ...(value && { value }) });

  test('Pull answers with the remote, the branch and the boxes; the branch pulled into is left to the host', () => {
    const { dialog, sent } = setup();
    assert.equal(dialog.pull(), true);
    assert.deepEqual(sent, [answer({ pull: { remote: 'origin', branch: 'main', rebase: false, stash: false } })]);
    assert.equal(dialog.isOpen, false);
    dialog.close();
    assert.equal(sent.length, 1, 'closing what is answered cancels nothing');
  });

  test('a dialog that is closed cancels its question, once', () => {
    const { dialog, sent } = setup();
    dialog.close();
    dialog.close();
    assert.deepEqual(sent, [answer()]);
  });

  test('another branch is answered, Pull waits for the next question, and the boxes stay as they were', () => {
    const { dialog, sent } = setup({ behind: 0 });
    dialog.setOption('stash', true);
    dialog.choose('branch', 'dev');
    assert.deepEqual(sent, [answer({ choose: { remote: 'origin', branch: 'dev' } })]);
    assert.equal(dialog.canPull, false);
    assert.equal(dialog.pull(), false, 'Pull waits');
    assert.match(dialog.html(), /loading/);
    assert.equal(dialog.receive(2, update({ branch: 'dev', behind: 3, last: { rebase: true, stash: false } })), true);
    assert.equal(dialog.canPull, true);
    assert.match(dialog.html(), /pullBehind\(3\)/);
    assert.deepEqual(dialog.options, { rebase: false, stash: true }, 'what the user ticked stays, whatever the question says');
    dialog.pull();
    assert.deepEqual(sent.at(-1), answer({ pull: { remote: 'origin', branch: 'dev', rebase: false, stash: true } }, 2), 'the new question is the one answered');
  });

  test('a choice made while the host reads the one before waits for its question, and the question about the old one is not shown', () => {
    const { dialog, sent } = setup();
    dialog.choose('branch', 'dev');
    dialog.choose('branch', 'main');
    assert.equal(sent.length, 1, 'no question to answer yet');
    assert.equal(dialog.receive(2, update({ branch: 'dev', behind: 5 })), false);
    assert.deepEqual(sent.at(-1), answer({ choose: { remote: 'origin', branch: 'main' } }, 2), 'answered with what is chosen now');
    assert.equal(dialog.canPull, false, 'still waiting for main');
    assert.equal(dialog.receive(3, update({ branch: 'main', behind: 1 })), true);
    assert.match(dialog.html(), /pullBehindOne/);
  });

  test('a question for a dialog that is closed is answered with nothing and opens nothing', () => {
    const { dialog, sent } = setup();
    dialog.choose('branch', 'dev');
    dialog.close();
    sent.length = 0;
    assert.equal(dialog.receive(2, update({ branch: 'dev' })), false);
    assert.deepEqual(sent, [answer(undefined, 2)]);
    assert.equal(dialog.isOpen, false);
  });

  test('a choice that could not be read ends the waiting, and Pull stays off for it until another one is made', () => {
    const { dialog } = setup();
    dialog.choose('branch', 'dev');
    assert.equal(dialog.receive(2, update({ branch: 'dev', failed: true, behind: undefined, changes: undefined, overwritten: undefined })), true);
    assert.doesNotMatch(dialog.html(), /loading/);
    assert.equal(dialog.canPull, false);
    assert.equal(dialog.hint(), null);
    dialog.choose('branch', 'main');
    dialog.receive(3, update());
    assert.equal(dialog.canPull, true);
  });

  test('another remote keeps the branch of the same name as the one pulled into, else none; without one Pull is off', () => {
    const { dialog, sent } = setup({ into: 'dev', branch: 'dev' });
    dialog.choose('remote', 'up/stream');
    assert.deepEqual(dialog.choice, { remote: 'up/stream', branch: 'dev' });
    assert.deepEqual(sent.at(-1), answer({ choose: { remote: 'up/stream', branch: 'dev' } }));

    const other = setup();
    other.dialog.choose('remote', 'up/stream');
    assert.deepEqual(other.dialog.choice, { remote: 'up/stream', branch: '' }, 'up/stream has no main');
    assert.deepEqual(other.sent.at(-1), answer({ choose: { remote: 'up/stream' } }));
    other.dialog.receive(2, update({ remote: 'up/stream', branch: undefined, behind: undefined, changes: undefined, overwritten: undefined }));
    assert.equal(other.dialog.canPull, false);
    assert.match(other.dialog.html(), /<option value="" selected>/, 'the list of branches shows that none is chosen');
    assert.match(other.dialog.html(), /up\/stream\/dev/, 'the branches are named with their remote');
  });

  test('without an upstream nothing is chosen and nothing said; a deleted upstream is named', () => {
    const none = setup({ branch: undefined, behind: undefined, changes: undefined, overwritten: undefined }).dialog;
    assert.equal(none.canPull, false);
    assert.equal(none.hint(), null);
    assert.match(none.html(), /data-pullact="pull" disabled/);
    const gone = setup({ branch: undefined, gone: 'origin/feat', behind: undefined, changes: undefined, overwritten: undefined }).dialog;
    assert.deepEqual(gone.hint(), { kind: 'warn', text: 'errUpstreamGone(origin/feat)' });
  });
});
