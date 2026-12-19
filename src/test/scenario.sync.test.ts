import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync, rmSync } from 'fs';
import * as path from 'path';
import type { FetchOptions } from '../git/git';
import { Scenario } from './scenario';
import { freshness } from '../window/flows';

// README, "Stay in sync": Fetch, Pull and the conflict window, from the click to what the view shows afterwards.
// Real view, real handlers, real Git repositories (a server and a colleague who pushes); see scenario.ts for what is left out.

let s: Scenario;
const start = async () => { s = new Scenario().withServer(); await s.open(); return s; };
afterEach(() => s?.dispose());

const box = (name: string) => s.page.$<HTMLInputElement>(`#pulldlg [data-pullopt="${name}"]`);
const file = (name: string) => readFileSync(path.join(s.h.t.dir, name), 'utf8').split('\n');
const pull = async () => { await s.click('[data-action="pull"]'); };

describe('Fetch', () => {
  test('starts with all remotes, and shows how far behind the branch is once the colleague has pushed', async () => {
    await start();
    assert.equal(s.page.text('#behind'), '', 'in sync: no badge');
    s.colleaguePushes('a.txt', 3, 'from the colleague');

    await s.click('[data-action="fetch"]');
    assert.equal(s.page.$('#fetchdlg').hidden, false, 'asks from which remote');
    assert.equal(s.page.$<HTMLInputElement>('#fetchdlg [data-fetchopt="all"]').checked, true, 'all remotes is ticked, as in Fork');
    assert.equal(s.page.$<HTMLSelectElement>('#fremote').disabled, true, 'and the list of remotes is off');
    await s.click('#fetchdlg [data-fetchact="fetch"]');

    assert.deepEqual(s.page.sentOf('fetch'), [{ type: 'fetch' }], 'the message names no remote');
    assert.equal(s.page.$('#fetchdlg').hidden, true);
    assert.equal(s.page.text('#behind'), '1');
  });

  test('can name one remote', async () => {
    await start();
    await s.click('[data-action="fetch"]');
    await s.click('#fetchdlg [data-fetchopt="all"]');
    assert.equal(s.page.$<HTMLSelectElement>('#fremote').disabled, false, 'the list of remotes is on');
    await s.click('#fetchdlg [data-fetchact="fetch"]');
    assert.deepEqual(s.page.sentOf('fetch'), [{ type: 'fetch', remote: 'origin' }]);
  });

  test('has nothing to do in a repository without a remote', async () => {
    s = new Scenario();
    await s.open();
    await s.click('[data-action="fetch"]');
    assert.equal(s.page.$('#fetchdlg').hidden, false);
    assert.equal(s.page.$<HTMLButtonElement>('#fetchdlg [data-fetchact="fetch"]').disabled, true);
    await s.click('#fetchdlg [data-fetchact="fetch"]');
    assert.deepEqual(s.page.sentOf('fetch'), []);
    assert.equal(s.page.$('#fetchdlg').hidden, false, 'the dialog stays');
  });
});

describe('Pull', () => {
  test('says where from, where to and how many commits are new', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'one');
    await pull();
    assert.match(s.page.text('#pulldlg'), /origin\/main/);
    assert.match(s.page.text('#pulldlg'), /Into\s*main/, 'and into which branch');
    assert.equal(s.page.$('#pulldlg .phint').hidden, true, 'nothing blocks, so there is no hint');
    assert.equal(box('rebase').checked || box('stash').checked, false, 'nothing is ticked before anything was chosen');
    assert.match(s.page.text('#pulldlg'), /1 new commit(?!s)/, 'one is not "1 new commits"');
    await s.click('#pulldlg [data-pullact="close"]');

    s.colleaguePushes('a.txt', 4, 'two');
    freshness.at.clear(); // the first fetch is long ago; within 20 seconds the second pull would not ask the server again
    await pull();
    assert.match(s.page.text('#pulldlg'), /2 new commits/);
  });

  test('a blocked merge is explained, and with stash ticked the local change comes back next to the new commit', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    s.editLocally('a.txt', 20, 'my change');

    await pull();
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.match(s.page.text('#pulldlg .phint'), /a\.txt/, 'says which file blocks the merge');
    assert.equal(box('stash').checked, false, 'it does not tick the box itself');

    box('stash').click();
    assert.match(s.page.text('#pulldlg .phint'), /./, 'the hint says what happens to the local change');
    await s.click('#pulldlg [data-pullact="pull"]');

    assert.deepEqual(s.page.sentOf('pull'), [{ type: 'pull', remote: 'origin', branch: 'main', into: 'main', rebase: false, stash: true }], 'the boxes as ticked');
    assert.equal(s.page.$('#pulldlg').hidden, true);
    assert.equal(file('a.txt')[2], 'from the colleague', 'the new commit is in');
    assert.equal(file('a.txt')[19], 'my change', 'the local change is back');
    assert.equal(s.page.text('#behind'), '', 'up to date again');
    assert.equal(s.page.text('#changes-count'), '1', 'the local change is still pending');
    assert.deepEqual(s.h.ui.errors, []);
    assert.deepEqual(s.page.errors, []);
  });

  test('a local change that clashes with the new commit opens the conflict window and the banner', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    s.editLocally('a.txt', 3, 'from me');

    await pull();
    assert.match(s.page.text('#pulldlg .phint'), /a\.txt/);
    box('stash').click();
    await s.click('#pulldlg [data-pullact="pull"]');

    assert.equal(s.page.$('#conflictdlg').hidden, false);
    assert.match(s.page.text('#conflictdlg'), /1 file has conflicts\./, 'one file is said in the singular');
    assert.match(s.page.text('#conflictdlg'), /a\.txt/);
    const printed = s.page.$<HTMLDetailsElement>('#conflictdlg details.cout');
    assert.equal(printed.open, false, 'what Git printed is behind a fold');
    assert.match(printed.textContent ?? "", /resulted in conflicts/);
    assert.equal(s.page.$('#mergebar').hidden, false, 'the banner takes over');
  });

  test('without the stash box Git refuses a pull that is in the way, and the user hears why', async () => {
    await start();
    s.colleaguePushes('a.txt', 20, 'from the colleague');
    s.editLocally('a.txt', 1, 'my change');
    await pull();
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /overwritten/, 'the reason Git gave, not "Failed to execute git"');
    assert.equal(file('a.txt')[19], '20', 'nothing was pulled');
    assert.equal(file('a.txt')[0], 'my change', 'and the change is where it was');
  });

  test('a dialog that was cancelled keeps nothing for the next time', async () => {
    await start();
    s.colleaguePushes('b.txt', 5, 'one');
    await pull();
    box('rebase').click();
    await s.click('#pulldlg [data-pullact="close"]');
    assert.equal(s.page.$('#pulldlg').hidden, true);
    assert.deepEqual(s.page.sentOf('pull'), [], 'nothing was sent');
    await pull();
    assert.equal(box('rebase').checked, false, 'the box did not stay ticked');
  });

  test('without an earlier choice the rebase box follows the Git settings and the stash box is off', async () => {
    await start();
    s.h.t.git('config', 'pull.rebase', 'true');
    s.colleaguePushes('b.txt', 5, 'from the colleague');
    await pull();
    assert.equal(box('rebase').checked, true);
    assert.equal(box('stash').checked, false);
  });

  test('starts with the boxes as the user left them the last time, whatever the settings say', async () => {
    await start();
    s.colleaguePushes('b.txt', 5, 'one');
    await pull();
    box('rebase').click();
    box('stash').click();
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(s.page.sentOf('pull').at(-1), { type: 'pull', remote: 'origin', branch: 'main', into: 'main', rebase: true, stash: true });

    s.colleaguePushes('b.txt', 6, 'two');
    await pull();
    assert.equal(box('rebase').checked, true, 'ticked last time');
    assert.equal(box('stash').checked, true);
    box('rebase').click();
    box('stash').click();
    await s.click('#pulldlg [data-pullact="pull"]');

    s.h.t.git('config', 'pull.rebase', 'true');
    s.colleaguePushes('b.txt', 7, 'three');
    await pull();
    assert.equal(box('rebase').checked, false, 'unticked last time, although the setting says rebase');
    assert.equal(box('stash').checked, false);
  });
});

describe('Pull: where from', () => {
  const list = (id: string) => s.page.$<HTMLSelectElement>(`#${id}`);
  const offered = (id: string) => [...list(id).options].map(o => o.textContent ?? '');
  const pullButton = () => s.page.$<HTMLButtonElement>('#pulldlg [data-pullact="pull"]');

  test('another branch is fetched and counted anew, the boxes stay as ticked, and the pull takes it without tracking it', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'on dev', 'dev');
    s.colleaguePushes('b.txt', 4, 'on dev again', 'dev');
    await pull();
    assert.equal(list('pullremote').value, 'origin', 'the lists start at the upstream');
    assert.equal(list('pullbranch').value, 'main');
    assert.ok(offered('pullbranch').includes('origin/dev'), `the branches of the remote, fetched: ${offered('pullbranch')}`);
    assert.match(s.page.text('#pulldlg .phint'), /up to date/);
    // "Loading…" and the hint come and go, so the height changes: the dialog hangs from a fixed top instead of the middle
    assert.equal(s.page.css('#pulldlg').alignItems, 'flex-start', 'it does not jump when its height changes');
    assert.match(s.page.css('#pulldlg .sdlg').marginTop, /^[1-9]/, 'at some distance from the top');

    box('rebase').click();
    s.page.select('#pullbranch', 'dev');
    assert.equal(pullButton().disabled, true, 'Pull waits for the answer');
    assert.match(s.page.text('#pulldlg'), /Loading/);
    await s.settle();
    assert.match(s.page.text('#pulldlg'), /2 new commits/);
    assert.equal(pullButton().disabled, false);
    assert.equal(box('rebase').checked, true, 'the box the user ticked stays');
    assert.equal(s.page.document.activeElement?.id, 'pullbranch', 'the focus stays on the list');

    await s.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(s.page.sentOf('pull'), [{ type: 'pull', remote: 'origin', branch: 'dev', into: 'main', rebase: true, stash: false }]);
    assert.equal(file('b.txt')[3], 'on dev again', 'dev is in main');
    assert.equal(s.h.t.git('rev-parse', '--abbrev-ref', 'main@{upstream}').trim(), 'origin/main', 'the tracking is as it was');
    assert.deepEqual(s.h.ui.errors, []);

    await pull();
    assert.equal(list('pullbranch').value, 'main', 'a new dialog starts at the upstream again');
  });

  test('without an upstream the dialog opens on origin with no branch; another remote picks the branch of the same name', async () => {
    await start();
    s.withRemote('backup');
    s.h.repo.state.remotes.reverse(); // origin is preferred, also when it is not the first
    s.h.t.git('checkout', '-q', '-b', 'feat');
    s.h.t.git('push', '-q', 'backup', 'feat');
    s.h.t.tryGit('branch', '--unset-upstream', 'feat'); // push.autoSetupRemote of the machine must not give it one
    await s.h.repo.status();

    await pull();
    assert.deepEqual(s.h.ui.errors, [], 'no message instead of the dialog');
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, '', 'no branch');
    assert.match(s.page.text('#pulldlg'), /Into\s*feat/);
    assert.equal(pullButton().disabled, true, 'Pull waits for a branch');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(s.page.sentOf('pull'), []);

    await s.select('#pullremote', 'backup');
    assert.equal(list('pullbranch').value, 'feat', 'backup has a branch of the same name');
    assert.equal(pullButton().disabled, false);
    await s.select('#pullremote', 'origin');
    assert.equal(list('pullbranch').value, '', 'origin has none: the list is empty again');
    assert.equal(pullButton().disabled, true);
    await s.select('#pullbranch', 'main');
    assert.equal(pullButton().disabled, false);
  });

  test('an upstream deleted on the server: the dialog opens on its remote with no branch and says why', async () => {
    await start();
    s.h.t.git('push', '-q', '-u', 'origin', 'main:feat');
    s.h.t.git('checkout', '-q', '-b', 'feat', '--track', 'origin/feat');
    s.server('branch', '-D', 'feat');
    await s.h.repo.status();
    await pull();
    assert.deepEqual(s.h.ui.errors, []);
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, '');
    assert.match(s.page.text('#pulldlg .phint'), /origin\/feat.*no longer exists/);
    assert.equal(pullButton().disabled, true);
  });

  test('an answer to an earlier choice that comes late is dropped', async () => {
    await start();
    s.withRemote('backup');
    // backup/main is one commit ahead of main, origin/main is not
    s.h.t.git('commit', '-q', '--allow-empty', '-m', 'only on backup');
    s.h.t.git('push', '-q', 'backup', 'main');
    s.h.t.git('reset', '-q', '--hard', 'HEAD~1');
    await pull(); // origin is fetched now, so choosing it again needs no network
    const real = s.h.repo.fetch as unknown as (o?: FetchOptions) => Promise<void>;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    s.h.repo.fetch = (async (o?: FetchOptions) => {
      await held;
      await real(o);
    }) as unknown as typeof s.h.repo.fetch;
    const answers = () => s.h.posted.filter(m => m.type === 'pullInfo').length;
    const before = answers();
    s.page.select('#pullremote', 'backup'); // waits for its fetch
    s.page.select('#pullremote', 'origin');
    while (answers() === before) await new Promise(r => setTimeout(r, 20));
    release();
    await s.settle();
    assert.equal(answers(), before + 2, 'precondition: the answer for backup came, and last');
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, 'main');
    assert.match(s.page.text('#pulldlg .phint'), /up to date/, 'what origin/main would bring');
    assert.doesNotMatch(s.page.text('#pulldlg'), /\d new commit|Loading/);
    assert.equal(pullButton().disabled, false);
  });

  test('a fetch that fails leaves the dialog usable, with Pull off for that choice', async () => {
    await start();
    const backup = s.withRemote('backup');
    await pull();
    rmSync(backup, { recursive: true, force: true });
    await s.select('#pullremote', 'backup');
    assert.equal(s.h.ui.errors.length, 1, 'the user hears why');
    assert.equal(list('pullbranch').value, 'main');
    assert.doesNotMatch(s.page.text('#pulldlg'), /Loading/, 'not stuck loading');
    assert.equal(pullButton().disabled, true);
    await s.select('#pullremote', 'origin');
    assert.equal(pullButton().disabled, false, 'another choice works again');
  });

  test('"Pull into" on a remote branch opens the dialog with that branch', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'on dev', 'dev');
    await s.click('[data-action="fetch"]');
    await s.click('#fetchdlg [data-fetchact="fetch"]');
    await s.type('#ref-filter', 'dev'); // opens every folder
    await s.rightClickAndChoose('#refs .ref[data-name="origin/dev"]', /^Pull into 'main'…$/);
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, 'dev');
    assert.match(s.page.text('#pulldlg'), /1 new commit(?!s)/);
    assert.deepEqual(s.h.ui.asked, [], 'no merge dialog');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(file('a.txt')[2], 'on dev');
    assert.deepEqual(s.h.ui.errors, []);
  });

  test('a branch checked out between the dialog and Pull: nothing is pulled', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    await pull();
    s.h.t.git('checkout', '-q', '-b', 'other');
    const before = s.h.t.git('rev-parse', 'HEAD');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /main/);
    assert.equal(s.h.t.git('rev-parse', 'HEAD'), before, 'other is untouched');
    assert.equal(s.h.t.git('rev-parse', 'main'), before, 'and so is main');
  });

  test('a branch without common history: the dialog opens without a prediction, and Git refuses the merge with its reason', async () => {
    await start();
    const { t } = s.h;
    t.git('checkout', '-q', '--orphan', 'alien');
    t.git('rm', '-q', '-r', '-f', '.');
    t.write('z.txt', 'z\n');
    t.commit('alien');
    t.git('push', '-q', 'origin', 'alien');
    t.git('checkout', '-q', 'main');
    t.git('branch', '-q', '-D', 'alien');
    s.editLocally('a.txt', 1, 'mine');
    freshness.at.clear();
    await pull();
    await s.select('#pullbranch', 'alien');
    assert.deepEqual(s.h.ui.errors, []);
    assert.match(s.page.text('#pulldlg'), /1 new commit(?!s)/);
    assert.equal(s.page.$('#pulldlg .phint').hidden, true, 'nothing to predict');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /unrelated histories/);
    assert.equal(file('a.txt')[0], 'mine', 'the change is where it was');
  });
});
