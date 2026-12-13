import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { Scenario } from './scenario';
import { lines } from './helpers';

// README, "Stage exactly what you want": the lists of Local Changes, staging a file, a hunk or single lines, discarding, committing, amending.

let s: Scenario;
afterEach(() => s?.dispose());

/** a.txt with two changes far apart (two hunks, the first one with two changed lines) and b.txt, committed. */
async function localChanges() {
  s = new Scenario();
  const { t } = s.h;
  t.write('a.txt', lines(30)); t.write('b.txt', 'b\n'); t.commit('base');
  const a = lines(30).split('\n');
  a[2] = 'changed three'; a[3] = 'changed four'; a[25] = 'changed twentysix';
  t.write('a.txt', a.join('\n'));
  await s.h.repo.status();
  await s.open();
  await s.click('#refresh');
  await s.click('.nav-item[data-view="changes"]');
}

const names = (list: 'unstaged' | 'staged') => [...s.page.document.querySelectorAll(`#${list} li .fname`)].map(e => e.textContent);
const cached = () => s.h.t.git('diff', '--cached', '--', 'a.txt');
const worktree = () => s.h.t.git('diff', '--', 'a.txt');
const hunkButton = (i: number, what: 'stage' | 'discard') => `#diff .hunk[data-i="${i}"] [data-hunk="${what}"]`;

describe('the lists', () => {
  test('show what is staged, what is not and what is new, and the count on the tab', async () => {
    await localChanges();
    s.h.t.write('new.txt', 'n\n'); s.h.t.write('b.txt', 'b2\n'); s.h.t.git('add', 'b.txt');
    await s.click('#refresh');
    assert.deepEqual(names('unstaged'), ['a.txt', 'new.txt']);
    assert.deepEqual(names('staged'), ['b.txt']);
    assert.equal(s.page.text('#changes-count'), '3');
    assert.match(s.page.text('#unstaged li:last-child .st'), /U/, 'the new file is marked untracked');
  });
});

describe('the arrow keys', () => {
  const selected = (list: 'unstaged' | 'staged') => [...s.page.document.querySelectorAll(`#${list} li.selected .fname`)].map(e => e.textContent);

  test('move through a list and show each file\'s diff', async () => {
    await localChanges();
    s.h.t.write('new.txt', 'n\n'); s.h.t.write('z.txt', 'z\n');
    await s.click('#refresh');
    await s.click('#unstaged li');
    assert.deepEqual(selected('unstaged'), ['a.txt']);

    await s.key('#unstaged', 'ArrowDown');
    assert.deepEqual(selected('unstaged'), ['new.txt']);
    assert.equal(s.page.text('#diff .dhead .fname'), 'new.txt', 'its diff is shown');

    await s.key('#unstaged', 'ArrowDown', { shiftKey: true });
    assert.deepEqual(selected('unstaged'), ['new.txt', 'z.txt'], 'Shift extends');
    await s.key('#unstaged', 'ArrowUp');
    assert.deepEqual(selected('unstaged'), ['new.txt']);
    assert.deepEqual(names('staged'), [], 'nothing was staged on the way');
  });
});

describe('a whole file', () => {
  test('is staged with the button or a double click and unstaged the same way', async () => {
    await localChanges();
    await s.click('#unstaged li');
    await s.click('#unstaged [data-bulk="stage"]');
    assert.deepEqual(names('staged'), ['a.txt']);
    assert.deepEqual(names('unstaged'), []);

    await s.click('#staged li', { detail: 2 });
    assert.deepEqual(names('unstaged'), ['a.txt'], 'a double click moves it back');
    assert.equal(cached(), '');
  });

  test('is discarded from the context menu after a question', async () => {
    await localChanges();
    await s.rightClick('#unstaged li');
    const entry = [...s.page.document.querySelectorAll<HTMLElement>('#menu .mi')].find(e => /^Discard changes/.test(e.textContent ?? ''));
    assert.ok(entry, `a Discard entry in the menu: ${s.page.text('#menu')}`);
    await s.click(`#menu .mi[data-i="${entry.dataset.i}"]`);
    assert.ok(s.h.ui.asked.some(q => q.startsWith('confirm')), 'it asks first');
    assert.equal(s.h.t.git('status', '--porcelain'), '', 'and the change is gone');
    assert.deepEqual(names('unstaged'), []);
  });
});

describe('a hunk', () => {
  test('is staged on its own, and the other stays', async () => {
    await localChanges();
    await s.click('#unstaged li');
    assert.equal(s.page.text(hunkButton(0, 'stage')), 'Stage hunk', 'the button names the hunk');
    // The buttons above the diff explain themselves beside them, in their row: a native tooltip (title) drops below the
    // pointer, onto the buttons of the first hunk
    assert.deepEqual([...s.page.document.querySelectorAll('#diff .dhead [title]')].map(e => e.outerHTML), [], 'no title in the header of the diff');
    assert.equal(s.page.$('#diff .dhead [data-look="allCtx"]').dataset.tip, 'Show the whole file');
    assert.equal(s.page.$('#diff .dhead [data-look="allCtx"]').getAttribute('aria-label'), 'Show the whole file');
    assert.ok(s.page.$('#diff .dhead [data-file="open"]').dataset.tip, 'Open says more in its tip');
    assert.equal(s.page.css('#diff .dhead [data-look="allCtx"]').position, 'relative', 'the tip is placed by its button');
    await s.click(hunkButton(0, 'stage'));
    assert.match(cached(), /\+changed three/);
    assert.doesNotMatch(cached(), /changed twentysix/, 'the second hunk is not staged');
    assert.match(worktree(), /\+changed twentysix/, 'it is still a local change');
    assert.deepEqual(names('staged'), ['a.txt']);
    assert.deepEqual(names('unstaged'), ['a.txt'], 'the file is in both lists');
  });

  test('is discarded on its own after a question', async () => {
    await localChanges();
    await s.click('#unstaged li');
    await s.click(hunkButton(1, 'discard'));
    assert.ok(s.h.ui.asked.some(q => q.startsWith('confirm')));
    assert.doesNotMatch(worktree(), /changed twentysix/);
    assert.match(worktree(), /\+changed three/, 'the first hunk is untouched');
  });
});

describe('the hunk of a new file', () => {
  /** An untracked file, selected in Unstaged. */
  async function newFile(name: string, content: string) {
    await localChanges();
    s.h.t.write(name, content);
    await s.click('#refresh');
    const i = names('unstaged').indexOf(name);
    await s.click(`#unstaged li:nth-child(${i + 1})`);
    assert.equal(s.page.text('#diff .dhead .fname'), name);
  }
  const untracked = () => s.h.t.git('status', '--porcelain', '--untracked-files=all').split('\n').filter(l => l.startsWith('??')).map(l => l.slice(3));

  test('offers Stage and Discard, short or long, and staging takes the whole file', async () => {
    await newFile('long.txt', lines(200));
    assert.equal(s.page.document.querySelectorAll('#diff .hunk').length, 1, 'one hunk however long');
    assert.ok(s.page.document.querySelector(hunkButton(0, 'discard')), 'Discard is there');
    assert.equal(s.page.text(hunkButton(0, 'stage')), 'Stage', 'it stages the file, so it says Stage, as in Fork');
    await s.click(hunkButton(0, 'stage'));
    assert.deepEqual(names('staged'), ['long.txt']);
    assert.ok(!names('unstaged').includes('long.txt'), 'it left Unstaged');
    assert.equal(s.h.t.git('diff', '--cached', '--numstat', '--', 'long.txt').trim(), '200\t0\tlong.txt', 'all of it');

    s.h.t.write('short.txt', 'one\n');
    await s.click('#refresh');
    await s.click(`#unstaged li:nth-child(${names('unstaged').indexOf('short.txt') + 1})`);
    assert.ok(s.page.document.querySelector(hunkButton(0, 'stage')) && s.page.document.querySelector(hunkButton(0, 'discard')), 'a one-line file has both');
    assert.equal(s.page.document.querySelectorAll('#diff tr.pick').length, 0, 'single lines still cannot be picked');
  });

  test('Discard asks first and puts the file in the trash; cancelled, it stays', async () => {
    await newFile('new.txt', lines(3));
    s.h.ui.confirmAnswer = false;
    await s.click(hunkButton(0, 'discard'));
    assert.ok(s.h.ui.asked.some(q => q.startsWith('confirm')), 'it asks');
    assert.deepEqual(untracked(), ['new.txt'], 'cancelled: the file stays');

    s.h.ui.asked.length = 0;
    s.h.ui.confirmAnswer = true;
    await s.click(hunkButton(0, 'discard'));
    assert.ok(s.h.ui.asked.some(q => q.startsWith('confirm')), 'it asks again');
    assert.deepEqual(untracked(), [], 'the file is gone');
    assert.equal(s.h.ui.trashed.length, 1, 'into the trash');
    assert.match(s.h.ui.trashed[0], /new\.txt$/);
    assert.ok(!names('unstaged').includes('new.txt'));
    assert.match(worktree(), /\+changed three/, 'a.txt is untouched');
  });

  test('an empty or binary new file has no hunk and so no buttons', async () => {
    await newFile('empty.txt', '');
    assert.equal(s.page.document.querySelectorAll('#diff [data-hunk]').length, 0, 'empty');
    s.h.t.write('bin.dat', Buffer.from([0, 1, 2, 0, 255, 0]));
    await s.click('#refresh');
    await s.click(`#unstaged li:nth-child(${names('unstaged').indexOf('bin.dat') + 1})`);
    assert.equal(s.page.text('#diff .dhead .fname'), 'bin.dat');
    assert.equal(s.page.document.querySelectorAll('#diff [data-hunk]').length, 0, 'binary');
  });
});

describe('single lines', () => {
  test('only the lines you select are staged', async () => {
    await localChanges();
    await s.click('#unstaged li');
    const added = [...s.page.document.querySelectorAll<HTMLElement>('#diff .hunk[data-i="0"] tr.pick')].find(r => /changed three/.test(r.textContent ?? ''));
    assert.ok(added, 'the added line can be picked');
    await s.click(`#diff .hunk[data-i="0"] tr.pick[data-l="${added.dataset.l}"]`);
    await s.click('#diff .hunk[data-i="0"] [data-lines="stage"]');
    assert.match(cached(), /\+changed three/);
    assert.doesNotMatch(cached(), /changed four/, 'the neighbour is not staged');
    assert.match(worktree(), /\+changed four/);
  });

  test('dragging over lines marks all of them, and the selected text stays for copying', async () => {
    await localChanges();
    await s.click('#unstaged li');
    const row = (text: RegExp) => {
      const found = [...s.page.document.querySelectorAll<HTMLElement>('#diff .hunk[data-i="0"] tr.pick')].find(r => text.test(r.textContent ?? ''));
      assert.ok(found, String(text));
      return `#diff .hunk[data-i="0"] tr.pick[data-l="${found.dataset.l}"] .tx`;
    };
    const marked = () => [...s.page.document.querySelectorAll('#diff tr.sel .tx')].map(c => c.textContent);

    const numbers = (text: RegExp) => row(text).replace(/\.tx$/, '.ln');
    s.page.dragSelect(numbers(/changed four/), numbers(/changed three/));
    assert.deepEqual(marked(), ['changed three', 'changed four'], 'upwards and on the line numbers, too');

    s.page.dragSelect(row(/changed three/), '#diff .hunk[data-i="0"] .hhead');
    assert.ok(marked().length >= 2, 'let go outside the table: up to its end');

    s.page.dragSelect(row(/changed three/), row(/changed four/));
    assert.deepEqual(marked(), ['changed three', 'changed four']);
    assert.match(s.page.document.getSelection()!.toString(), /changed three/);
    await s.click('#diff .hunk[data-i="0"] [data-lines="stage"]');
    assert.match(cached(), /\+changed three/);
    assert.match(cached(), /\+changed four/);
    assert.doesNotMatch(cached(), /changed twentysix/);
  });
});

describe('a line of the diff', () => {
  /** The selector of the row in hunk 0 whose sign and text match. */
  const rowOf = (sign: string, text: string) => {
    const rows = [...s.page.document.querySelectorAll<HTMLElement>('#diff .hunk[data-i="0"] table tr')];
    const i = rows.findIndex(r => r.querySelector('.sg')?.textContent === sign && r.querySelector('.tx')?.textContent === text);
    assert.ok(i >= 0, `${sign}${text}`);
    return `#diff .hunk[data-i="0"] table tr:nth-child(${i + 1})`;
  };
  const opened = () => s.windowMessages.filter(m => m.type === 'openFile');
  const marked = () => [...s.page.document.querySelectorAll('#diff tr.sel .tx')].map(c => c.textContent);

  test('opens the file in the editor at that line, for added, removed and unchanged lines, and leaves the marks alone', async () => {
    await localChanges();
    await s.click('#unstaged li');
    await s.click(rowOf('+', 'changed four'));
    assert.deepEqual(marked(), ['changed four']);

    await s.rightClick(rowOf('+', 'changed three'));
    assert.deepEqual(s.menuEntries(), ['Open in editor at line 3']);
    assert.deepEqual(marked(), ['changed four'], 'a right click marks nothing');
    await s.menu(/^Open in editor at line/);
    assert.deepEqual(opened(), [{ type: 'openFile', path: 'a.txt', line: 3 }]);

    await s.rightClickAndChoose(rowOf('-', '4'), /^Open in editor at line 3$/); // a removed line: where it stood
    await s.rightClickAndChoose(rowOf(' ', '6'), /^Open in editor at line 6$/);
    assert.deepEqual(opened().map(m => m.type === 'openFile' && m.line), [3, 3, 6]);
    assert.deepEqual(marked(), ['changed four']);
  });

  test('the header of a hunk has no such menu', async () => {
    await localChanges();
    await s.click('#unstaged li');
    await s.rightClick('#diff .hunk[data-i="0"] .hhead');
    assert.equal(s.page.$('#menu').hidden, true);
    assert.deepEqual(opened(), []);
  });

  test('in the staged diff the host is told so: it finds the line in the working copy', async () => {
    await localChanges();
    await s.click('#unstaged li');
    await s.click(hunkButton(0, 'stage'));
    await s.click('#staged li');
    // The number counts in the index and the line may stand elsewhere in the working copy: the entry names none
    await s.rightClickAndChoose(rowOf('+', 'changed three'), /^Open in editor at this line$/);
    assert.deepEqual(opened(), [{ type: 'openFile', path: 'a.txt', line: 3, staged: true }]);
  });
});

describe('committing', () => {
  test('commits what is staged with the message, and the box is empty again', async () => {
    await localChanges();
    await s.click('#unstaged li');
    await s.click('#unstaged [data-bulk="stage"]');
    await s.type('#c-subject', 'Change a.txt');
    await s.type('#c-body', 'Two spots.');
    await s.click('#c-commit');
    assert.equal(s.h.t.git('log', '-1', '--format=%s').trim(), 'Change a.txt');
    assert.match(s.h.t.git('log', '-1', '--format=%b'), /Two spots\./);
    assert.deepEqual(names('staged'), []);
    assert.equal(s.page.$<HTMLInputElement>('#c-subject').value, '', 'the message is cleared');
  });

  test('Amend puts the last message into the box and rewrites the last commit instead of adding one', async () => {
    await localChanges();
    const before = s.h.t.git('rev-list', '--count', 'HEAD').trim();
    await s.click('#unstaged li');
    await s.click('#unstaged [data-bulk="stage"]');
    s.page.$<HTMLInputElement>('#c-amend').click();
    await s.settle();
    assert.equal(s.page.$<HTMLInputElement>('#c-subject').value, 'base', 'the message of the last commit');
    await s.type('#c-subject', 'base, amended');
    await s.click('#c-commit');
    assert.equal(s.h.t.git('rev-list', '--count', 'HEAD').trim(), before, 'no new commit');
    assert.equal(s.h.t.git('log', '-1', '--format=%s').trim(), 'base, amended');
    assert.match(s.h.t.git('show', '--stat', '--format=', 'HEAD'), /a\.txt/, 'and the staged change went into it');
  });
});
