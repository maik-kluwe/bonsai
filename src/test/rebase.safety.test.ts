import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { answerRebase } from '../views/rebaseDialog';
import { t } from '../shared/i18n';
import { FlowHarness } from './flowHarness';
import { WebviewPage } from './dom';
import { Scenario } from './scenario';

// The interactive rebase at its edges: a plan that went stale, squashed messages, a hook that refuses a new message,
// a reload of the window.

let h: FlowHarness;
let page: WebviewPage;
let pending: Promise<void>[];
let failures: string[];
afterEach(() => { page?.close(); h?.dispose(); });

/** main with base, first, second, third; the dialog is opened on "first", so it holds the last three. */
async function openDialog() {
  h = new FlowHarness();
  const { t } = h;
  t.write('a.txt', '0\n'); t.commit('base');
  for (const n of ['first', 'second', 'third']) { t.write(`${n}.txt`, n); t.commit(n); }
  await h.repo.status();
  const range = await h.svc.rebaseRange(t.git('rev-parse', 'HEAD~2').trim());
  pending = [];
  failures = [];
  const dialog = { range, svc: h.svc, repo: h.repo as never, ui: h.ui, track: <T>(run: () => Promise<T>) => run(), post: (m: unknown) => page.send(m as { type: string }), close: () => {} };
  const onPost = (m: unknown) => {
    pending.push(Promise.resolve().then(() => answerRebase(m as never, dialog)).catch(e => { failures.push(String((e as Error).message ?? e)); }));
  };
  page = new WebviewPage(onPost as never, 'rebase');
  await settle();
  return { dialog, onPost };
}

const settle = async () => { while (pending.length) await pending.shift(); };
const choose = (d: number, action: string) => {
  const select = page.$<HTMLSelectElement>(`#rows select[data-d="${d}"]`);
  select.value = action;
  select.dispatchEvent(new page.dom.window.Event('change', { bubbles: true }));
};
const type = (d: number, text: string) => {
  const box = page.$<HTMLTextAreaElement>(`#rows textarea[data-d="${d}"]`);
  box.value = text;
  box.dispatchEvent(new page.dom.window.Event('input', { bubbles: true }));
};
const start = async () => { page.$('#start').click(); await settle(); };
const subjects = (ref = 'HEAD') => h.t.git('log', '--format=%s', ref).trim().split('\n');

describe('1: the plan is the one of the moment the dialog opened', () => {
  test('a commit made while the dialog is open is not lost by Start', async () => {
    await openDialog();
    h.t.write('fourth.txt', 'fourth'); h.t.commit('fourth');
    choose(1, 'reword'); type(1, 'second, reworded');
    await start();
    assert.ok(subjects().includes('fourth'), `"fourth" must survive (refused or kept); log now: ${subjects().join(' | ')}; errors: ${failures.join(' | ')}`);
  });

  test('after a checkout of another branch, Start does not rewrite that branch', async () => {
    await openDialog();
    h.t.git('checkout', '-q', '-b', 'other', 'HEAD~3');
    h.t.write('o.txt', 'o'); h.t.commit('other work');
    await start();
    assert.deepEqual(subjects('other'), ['other work', 'base'], `branch other must be untouched; errors: ${failures.join(' | ')}`);
  });
});

describe('2: reword, then squash into the same commit', () => {
  test('the message box then also holds the message of the squashed commit', async () => {
    await openDialog();
    // rows newest first: 0 third, 1 second, 2 first
    choose(2, 'reword'); type(2, 'first, reworded');
    choose(1, 'squash');
    const box = page.$<HTMLTextAreaElement>('#rows textarea[data-d="2"]').value;
    await start();
    const message = h.t.git('log', '-n1', '--format=%B', 'HEAD~1').trim();
    assert.match(message, /second/, `the box showed ${JSON.stringify(box)}, the commit says ${JSON.stringify(message)}; errors: ${failures.join(' | ')}`);
  });

  test('without any reword: an edited squash message also takes a later squash in', async () => {
    await openDialog();
    choose(1, 'squash');
    type(2, 'first and second, by hand');
    choose(0, 'squash');
    const box = page.$<HTMLTextAreaElement>('#rows textarea[data-d="2"]').value;
    assert.match(box, /third/, `the box shows: ${JSON.stringify(box)}`);
  });
});

describe('3: an exec step that fails (a hook refuses the new message)', () => {
  /** The main view on a repo whose commit-msg hook refuses "BAD"; then the plan "reword first to 'first BAD', reword third". */
  async function failingExec(third = 'third, reworded', prepare?: () => void) {
    s = new Scenario();
    const { t } = s.h;
    t.write('a.txt', '0\n'); t.commit('base');
    for (const n of ['first', 'second', 'third']) { t.write(`${n}.txt`, n); t.commit(n); }
    prepare?.();
    refuseBad();
    await s.h.repo.status();
    await s.open();
    const range = await s.h.svc.rebaseRange(t.git('rev-parse', 'HEAD~2').trim());
    const entries = range.commits.map((c, i) => ({ ...c, action: (i === 1 ? 'pick' : 'reword') as 'pick', ...(i === 0 && { edited: 'first BAD' }), ...(i === 2 && { edited: third }) }));
    const error = await s.h.svc.interactiveRebase(range.base, entries, { autostash: false }).then(() => 'none', e => String((e as Error).message ?? e));
    await s.click('#refresh');
    return error;
  }
  let s: Scenario;
  let hook: string;
  afterEach(() => s?.dispose());
  const gitDir = () => path.join(s.h.t.dir, '.git');
  /** A commit-msg hook that refuses every message with "BAD" in it. */
  function refuseBad() {
    const hooks = path.join(gitDir(), 'hooks');
    mkdirSync(hooks, { recursive: true });
    hook = path.join(hooks, 'commit-msg');
    writeFileSync(hook, '#!/bin/sh\nif grep -q BAD "$1"; then echo "commit-msg: BAD is not allowed" >&2; exit 1; fi\nexit 0\n');
    chmodSync(hook, 0o755);
  }
  function allowAll() {
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    chmodSync(hook, 0o755);
  }
  const rebaseHead = () => existsSync(path.join(gitDir(), 'REBASE_HEAD'));
  /**
   * vscode.git turns repo.commit into `rebase --continue` where it finds REBASE_HEAD and a rebase directory
   * (Repository.getRebaseCommit). At the halt on a refused message that would make Amend a Continue.
   */
  const vscodeGitSeesRebaseCommit = () => rebaseHead()
    && ['rebase-merge', 'rebase-apply'].some(d => existsSync(path.join(gitDir(), d)));

  test('the rebase stays visible in the banner (Continue/Abort) and the message files stay', async () => {
    const error = await failingExec();
    const facts = `rebase-merge=${existsSync(path.join(gitDir(), 'rebase-merge'))} bonsai-rebase=${existsSync(path.join(gitDir(), 'bonsai-rebase'))} REBASE_HEAD=${s.h.t.tryGit('rev-parse', '-q', '--verify', 'REBASE_HEAD').code === 0} mergeState=${JSON.stringify(await s.h.svc.mergeState())} error=${JSON.stringify(error)}`;
    assert.ok(existsSync(path.join(gitDir(), 'rebase-merge')), `Git still has the rebase open: ${facts}`);
    assert.equal(s.page.$('#mergebar').hidden, false, `the banner must show the stopped rebase: ${facts}`);
    assert.ok(existsSync(path.join(gitDir(), 'bonsai-rebase')), `the message files must outlast the stop: ${facts}`);
  });

  // Decision 2a: no automatic rerun; Resolve offers the refused message for Amend, then Continue goes on
  const log = () => s.h.t.git('log', '--format=%s').trim().split('\n');
  const field = (selector: string) => s.page.$<HTMLInputElement>(selector);
  const bar = (action: string) => `#mergebar button[data-merge="${action}"]`;
  const asked = () => s.h.ui.asked.filter(q => q === `confirm: ${t('confirmContinueRefused')}`).length;

  test('once the hook lets it through, Resolve, Amend and Continue apply both rewords', async () => {
    await failingExec();
    allowAll();
    assert.ok(s.page.$('#mergebar').textContent!.includes(t('rebaseRefused')), s.page.text('#mergebar'));
    assert.equal(s.page.document.querySelector(bar('skip')), null, 'nothing to skip: the commit is there');
    await s.click(bar('resolve'));
    assert.equal(field('#c-amend').checked, true);
    assert.equal(field('#c-subject').value, 'first BAD', 'the refused message, not the old one');
    await s.click('#c-commit');
    assert.deepEqual(s.h.ui.errors, [], 'the amend went through');
    await s.click(bar('continue'));
    assert.equal(asked(), 0, 'the message was taken over: no question');
    assert.deepEqual(log(), ['third, reworded', 'second', 'first BAD', 'base'], `errors: ${s.h.ui.errors.join(' | ')}`);
    assert.equal(s.page.$('#mergebar').hidden, true);
    assert.equal(existsSync(path.join(gitDir(), 'bonsai-rebase')), false, 'the message files go with the end of the rebase');
  });

  test('a later reword refused as well: each stop offers its own message, an edited one counts as taken over', async () => {
    await failingExec('third BAD');
    // the box is filled when the stop arrives, Resolve ticks Amend
    assert.equal(field('#c-subject').value, 'first BAD');
    await s.click(bar('resolve'));
    await s.click('#c-commit');
    assert.equal(s.h.ui.errors.length, 1, 'the hook refuses the amend, too');
    await s.type('#c-subject', 'first good');
    await s.click('#c-commit');
    await s.click(bar('continue'));
    assert.equal(asked(), 0, 'an edited message counts as taken over');
    assert.ok(existsSync(path.join(gitDir(), 'rebase-merge')), 'stopped again at the second reword');
    assert.equal(s.page.$('#mergebar').hidden, false);
    assert.equal(field('#c-subject').value, 'third BAD', 'the second refused message is offered now');
    assert.equal(field('#c-amend').checked, false, 'Amend waits for Resolve');
    await s.type('#c-subject', 'third good');
    await s.click(bar('resolve'));
    assert.equal(field('#c-subject').value, 'third good', 'Resolve keeps what the user typed');
    await s.click('#c-commit');
    await s.click(bar('continue'));
    assert.deepEqual(log(), ['third good', 'second', 'first good', 'base'], `errors: ${s.h.ui.errors.join(' | ')}`);
    assert.equal(s.page.$('#mergebar').hidden, true);
    assert.equal(existsSync(path.join(gitDir(), 'bonsai-rebase')), false);
  });

  test('while it waits, a new rebase or pull is refused before it touches the message files', async () => {
    await failingExec();
    const { t: repo, svc } = s.h;
    // a branch with a commit HEAD lacks, so that a pull has something to take
    repo.git('update-ref', 'refs/heads/up', repo.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'up').trim());
    const files = () => readdirSync(path.join(gitDir(), 'bonsai-rebase')).sort().join(' ');
    const before = { files: files(), todo: readFileSync(path.join(gitDir(), 'rebase-merge', 'git-rebase-todo'), 'utf8'), log: log() };
    const range = await svc.rebaseRangeOnto('HEAD~1');
    const attempts: [string, () => Promise<unknown>][] = [
      ['rebase', () => svc.rebase('up', { autostash: true })],
      ['interactive rebase', () => svc.interactiveRebase(range.base, range.commits.map(c => ({ ...c, action: 'pick' as const })), { autostash: true })],
      ['pull with merge', () => svc.integrate('up', { rebase: false, autostash: true })],
      ['pull with rebase', () => svc.integrate('up', { rebase: true, autostash: true })],
    ];
    for (const [name, run] of attempts) {
      await assert.rejects(run(), (e: Error) => e.message === t('errRebaseRunning'), name);
      assert.deepEqual({ files: files(), todo: readFileSync(path.join(gitDir(), 'rebase-merge', 'git-rebase-todo'), 'utf8'), log: log() }, before, name);
    }
    // and the waiting rebase still ends as planned
    await s.click(bar('continue'));
    assert.deepEqual(log(), ['third, reworded', 'second', 'first', 'base']);
  });

  test('Continue without taking the refused message over asks first', async () => {
    await failingExec();
    s.h.ui.confirmAnswer = false;
    await s.click(bar('continue'));
    assert.equal(asked(), 1);
    assert.deepEqual(log(), ['first', 'base'], 'declined: the rebase waits as it was');
    assert.ok(existsSync(path.join(gitDir(), 'bonsai-rebase')));
    s.h.ui.confirmAnswer = true;
    await s.click(bar('continue'));
    assert.equal(asked(), 2);
    assert.deepEqual(log(), ['third, reworded', 'second', 'first', 'base'], 'confirmed: on without the refused message');
  });

  /** At the halt: Git waits on the refused message, and nothing would make vscode.git continue instead of amending. */
  async function assertAmendable(refused: string) {
    assert.equal((await s.h.svc.mergeState())?.rebase?.refused, true, `waits on the refused message: ${JSON.stringify(await s.h.svc.mergeState())}`);
    assert.equal(rebaseHead(), false, 'no REBASE_HEAD at the halt');
    assert.equal(vscodeGitSeesRebaseCommit(), false);
    allowAll();
    await s.click(bar('resolve'));
    assert.equal(field('#c-subject').value, refused);
    const errors = s.h.ui.errors.length;
    await s.click('#c-commit');
    assert.deepEqual(s.h.ui.errors.slice(errors), [], 'the amend went through');
    assert.ok(existsSync(path.join(gitDir(), 'rebase-merge')), 'the amend did not go on with the rebase');
    assert.equal(log()[0], refused);
  }

  test('a conflict at an earlier step of the same rebase leaves no REBASE_HEAD at the halt', async () => {
    s = new Scenario();
    const { t } = s.h;
    t.write('a.txt', '0\n'); t.commit('base');
    t.write('a.txt', '1\n'); t.commit('first');
    t.write('a.txt', '2\n'); t.commit('second');
    t.write('third.txt', 'third'); t.commit('third');
    refuseBad();
    await s.h.repo.status();
    await s.open();
    // first dropped: second no longer applies, then the reword of third is refused
    const range = await s.h.svc.rebaseRange(t.git('rev-parse', 'HEAD~2').trim());
    const actions = ['drop', 'pick', 'reword'] as const;
    const entries = range.commits.map((c, i) => ({ ...c, action: actions[i], ...(i === 2 && { edited: 'third BAD' }) }));
    const outcome = await s.h.svc.interactiveRebase(range.base, entries, { autostash: false });
    assert.equal(outcome.conflicted, true);
    assert.equal(rebaseHead(), true, 'the conflict sets REBASE_HEAD');
    t.write('a.txt', '2\n'); t.git('add', 'a.txt');
    await s.click('#refresh');
    await s.click(bar('continue'));
    await assertAmendable('third BAD');
    await s.click(bar('continue'));
    assert.deepEqual(log(), ['third BAD', 'second', 'base']);
  });

  test('a REBASE_HEAD left behind by an older rebase is gone at the halt', async () => {
    await failingExec('third, reworded', () => {
      // an older rebase stopped on a conflict and was finished on the command line: Git keeps its REBASE_HEAD
      const { t } = s.h;
      t.git('checkout', '-q', '-b', 'old', 'HEAD~3');
      t.write('first.txt', 'other'); t.commit('old');
      assert.notEqual(t.tryGit('rebase', 'main').code, 0, 'the older rebase stops on a conflict');
      t.write('first.txt', 'both'); t.git('add', 'first.txt');
      t.git('-c', 'core.editor=true', 'rebase', '--continue');
      t.git('checkout', '-q', 'main');
      assert.equal(rebaseHead(), true, 'REBASE_HEAD outlived the older rebase');
      assert.equal(existsSync(path.join(gitDir(), 'rebase-merge')), false);
    });
    await assertAmendable('first BAD');
    await s.click(bar('continue'));
    assert.deepEqual(log(), ['third, reworded', 'second', 'first BAD', 'base']);
  });
});

// VS Code destroys the iframe of a hidden panel without retainContextWhenHidden (@types/vscode, WebviewPanelOptions),
// and reloads it on a move to another window anyway (docs/DEVELOPMENT.md). jsdom cannot hide a tab; the test reloads
// the page with the state it kept.
describe('4: the window keeps what the user chose when VS Code reloads it', () => {
  test('choices and typed messages survive a reload of the page (getState)', async () => {
    const { onPost } = await openDialog();
    choose(1, 'drop');
    choose(0, 'reword'); type(0, 'third, reworded');
    const kept = page.state;
    page.close();
    page = new WebviewPage(onPost as never, 'rebase', kept);
    await settle();
    const actions = [...page.document.querySelectorAll<HTMLSelectElement>('#rows select')].map(s => s.value);
    assert.deepEqual(actions, ['reword', 'drop', 'pick'], `kept state: ${JSON.stringify(kept)}`);
    assert.equal(page.$<HTMLTextAreaElement>('#rows textarea[data-d="0"]').value, 'third, reworded');
  });
});
