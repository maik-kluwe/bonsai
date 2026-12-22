import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import type { FetchOptions } from '../git/git';
import { Scenario } from './scenario';

// README, "Stay in sync": Fetch, Pull and the conflict window, from the click to what the view shows afterwards.
// Real view, real handlers, real Git repositories (a server and a colleague who pushes); see scenario.ts for what is left out.

let s: Scenario;
/** The fetches that went to the Git extension, as the flows ask for them. */
let fetches: FetchOptions[] = [];
const start = async () => {
  s = new Scenario({ dialogs: true }).withServer();
  fetches = [];
  const real = s.h.repo.fetch as unknown as (o?: FetchOptions) => Promise<void>;
  s.h.repo.fetch = (async (o?: FetchOptions) => { fetches.push(o ?? {}); await real(o); }) as unknown as typeof s.h.repo.fetch;
  await s.open();
  return s;
};
afterEach(() => s?.dispose());

const box = (name: string) => s.page.$<HTMLInputElement>(`#pulldlg [data-pullopt="${name}"]`);
const file = (name: string) => readFileSync(path.join(s.h.t.dir, name), 'utf8').split('\n');
const pull = async () => { await s.click('[data-action="pull"]'); };
const pullButton = () => s.page.$<HTMLButtonElement>('#pulldlg [data-pullact="pull"]');
/** The Fetch button of the toolbar, with all remotes as it comes. */
const fetchButton = async () => { await s.click('[data-action="fetch"]'); await s.click('#fetchdlg [data-fetchact="fetch"]'); fetches.length = 0; };
/** What the dialog answered with a pull, in order; its other answers (another choice, a cancel) are not among them. */
const pulled = () => s.page.sentOf('answer').flatMap(a => (a.value && typeof a.value === 'object' && !Array.isArray(a.value) && 'pull' in a.value ? [a.value.pull] : []));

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
  test('opens at once with what the last fetch left, says where from and where to, and does not claim to be current', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'one');
    const known = s.h.t.git('rev-parse', 'origin/main');
    await pull();
    assert.deepEqual(fetches, [], 'nothing was fetched to open it');
    assert.equal(s.h.t.git('rev-parse', 'origin/main'), known, 'the remote branch is as the last fetch left it');
    assert.match(s.page.text('#pulldlg'), /origin\/main/);
    assert.match(s.page.text('#pulldlg'), /Into\s*main/, 'and into which branch');
    assert.match(s.page.text('#pulldlg'), /Pull fetches the remote first/, 'the window says that the numbers are old');
    assert.match(s.page.text('#pulldlg .phint'), /as of the last fetch/, 'nothing new is "as of the last fetch", not "up to date"');
    assert.doesNotMatch(s.page.text('#pulldlg'), /up to date/i);
    assert.equal(box('rebase').checked || box('stash').checked, false, 'nothing is ticked before anything was chosen');
    assert.equal(pullButton().disabled, false, 'Pull is on: it asks the server');
    await s.click('#pulldlg [data-pullact="close"]');
    assert.deepEqual(fetches, []);
  });

  test('shows how many commits are new once the user has fetched, in the singular for one, and says since when', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'one');
    await fetchButton();
    await pull();
    assert.equal(s.page.$('#pulldlg .phint').hidden, true, 'nothing blocks, so there is no hint');
    assert.match(s.page.text('#pulldlg'), /1 new commit since the last fetch/, 'one is not "1 new commits"');
    await s.click('#pulldlg [data-pullact="close"]');

    s.colleaguePushes('a.txt', 4, 'two');
    await pull();
    assert.match(s.page.text('#pulldlg'), /1 new commit since/, 'the second commit is not known yet');
    await s.click('#pulldlg [data-pullact="close"]');
    await fetchButton();
    await pull();
    assert.match(s.page.text('#pulldlg'), /2 new commits since the last fetch/);
  });

  test('Pull fetches, then takes in what the window did not know of', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    await pull();
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(fetches, [{ remote: 'origin', prune: true }], 'one fetch, with the pull');
    assert.equal(file('a.txt')[2], 'from the colleague');
    assert.equal(s.page.text('#behind'), '');
    assert.deepEqual(s.h.ui.errors, []);
    assert.equal(s.page.$('#pulldlg').hidden, true);
  });

  test('a blocked merge is explained, and with stash ticked the local change comes back next to the new commit', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    s.editLocally('a.txt', 20, 'my change');
    await fetchButton();

    await pull();
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.match(s.page.text('#pulldlg .phint'), /a\.txt/, 'says which file blocks the merge');
    assert.equal(box('stash').checked, false, 'it does not tick the box itself');

    box('stash').click();
    assert.match(s.page.text('#pulldlg .phint'), /./, 'the hint says what happens to the local change');
    await s.click('#pulldlg [data-pullact="pull"]');

    assert.deepEqual(pulled(), [{ remote: 'origin', branch: 'main', rebase: false, stash: true }], 'the boxes as ticked');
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
    await fetchButton();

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

  test('a rebasing pull that stops on a conflict is logged as stopped, not as succeeded', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    s.editLocally('a.txt', 3, 'from me');
    s.h.t.git('commit', '-q', '-am', 'mine');
    await fetchButton();
    await pull();
    box('rebase').click();
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.page.$('#conflictdlg').hidden, false, 'the rebase stopped');

    await s.click('#activity');
    const first = s.page.$('#activity-pop .act-item');
    assert.match(first.textContent ?? '', /Pull/);
    assert.ok(first.classList.contains('open'), 'marked as open');
    assert.match(s.page.text('#activity-pop .act-detail'), /stopped, waiting for you/);
    assert.doesNotMatch(s.page.text('#activity-pop .act-detail'), /succeeded/);
  });

  test('without the stash box Git refuses a pull that is in the way, and the user hears why', async () => {
    await start();
    s.colleaguePushes('a.txt', 20, 'from the colleague');
    s.editLocally('a.txt', 1, 'my change');
    await fetchButton();
    await pull();
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /overwritten/, 'the reason Git gave, not "Failed to execute git"');
    assert.equal(file('a.txt')[19], '20', 'nothing was pulled');
    assert.equal(file('a.txt')[0], 'my change', 'and the change is where it was');
  });

  test('a window opened before any fetch warns of nothing, but Git still refuses what is in the way, and nothing is lost', async () => {
    await start();
    s.colleaguePushes('a.txt', 20, 'from the colleague');
    s.editLocally('a.txt', 1, 'my change');
    await pull();
    assert.equal(s.page.$<HTMLInputElement>('#pulldlg [data-pullopt="stash"]').checked, false);
    assert.doesNotMatch(s.page.text('#pulldlg .phint'), /overwritten/, 'it cannot know yet');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /overwritten/);
    assert.equal(file('a.txt')[0], 'my change');
    assert.equal(file('a.txt')[19], '20', 'nothing was pulled');
    assert.deepEqual(s.h.t.git('stash', 'list'), '');
  });

  test('a dialog that was cancelled keeps nothing for the next time, and fetches nothing', async () => {
    await start();
    s.colleaguePushes('b.txt', 5, 'one');
    await pull();
    box('rebase').click();
    await s.click('#pulldlg [data-pullact="close"]');
    assert.equal(s.page.$('#pulldlg').hidden, true);
    assert.deepEqual(pulled(), [], 'nothing was answered with a pull');
    assert.deepEqual(s.page.sentOf('answer').at(-1), { type: 'answer', id: s.page.sentOf('answer').at(-1)!.id }, 'the question was cancelled');
    assert.deepEqual(fetches, []);
    await pull();
    assert.equal(box('rebase').checked, false, 'the box did not stay ticked');
  });

  test('without an earlier choice the rebase box follows the Git settings and the stash box is off', async () => {
    await start();
    s.h.t.git('config', 'pull.rebase', 'true');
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
    assert.deepEqual(pulled().at(-1), { remote: 'origin', branch: 'main', rebase: true, stash: true });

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

  test('another branch is counted anew from what is known, without a fetch, the boxes stay as ticked, and the pull takes it without tracking it', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'on dev', 'dev');
    s.colleaguePushes('b.txt', 4, 'on dev again', 'dev');
    await fetchButton();
    fetches.length = 0;
    await pull();
    assert.equal(list('pullremote').value, 'origin', 'the lists start at the upstream');
    assert.equal(list('pullbranch').value, 'main');
    assert.ok(offered('pullbranch').includes('origin/dev'), `the branches of the remote: ${offered('pullbranch')}`);
    assert.match(s.page.text('#pulldlg .phint'), /as of the last fetch/);
    // "Loading…" and the hint come and go, so the height changes: the dialog hangs from a fixed top instead of the middle
    assert.equal(s.page.css('#pulldlg').alignItems, 'flex-start', 'it does not jump when its height changes');
    assert.match(s.page.css('#pulldlg .sdlg').marginTop, /^[1-9]/, 'at some distance from the top');

    box('rebase').click();
    s.page.select('#pullbranch', 'dev');
    assert.equal(pullButton().disabled, true, 'Pull waits for the host');
    assert.match(s.page.text('#pulldlg'), /Loading/);
    await s.settle();
    assert.match(s.page.text('#pulldlg'), /2 new commits since the last fetch/);
    assert.equal(pullButton().disabled, false);
    assert.equal(box('rebase').checked, true, 'the box the user ticked stays');
    assert.equal(s.page.document.activeElement?.id, 'pullbranch', 'the focus stays on the list');
    assert.deepEqual(fetches, [], 'choosing fetched nothing');

    await s.click('#pulldlg [data-pullact="pull"]');
    assert.deepEqual(pulled(), [{ remote: 'origin', branch: 'dev', rebase: true, stash: false }]);
    assert.deepEqual(fetches, [{ remote: 'origin', prune: true }], 'the pull fetched');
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
    assert.deepEqual(pulled(), []);

    await s.select('#pullremote', 'backup');
    assert.equal(list('pullbranch').value, 'feat', 'backup has a branch of the same name');
    assert.equal(pullButton().disabled, false);
    await s.select('#pullremote', 'origin');
    assert.equal(list('pullbranch').value, '', 'origin has none: the list is empty again');
    assert.equal(pullButton().disabled, true);
    await s.select('#pullbranch', 'main');
    assert.equal(pullButton().disabled, false);
    assert.deepEqual(fetches, [], 'none of this fetched');
  });

  test('an upstream deleted on the server shows as gone once the user has fetched: the dialog opens on its remote with no branch and says why', async () => {
    await start();
    s.h.t.git('push', '-q', '-u', 'origin', 'main:feat');
    s.h.t.git('checkout', '-q', '-b', 'feat', '--track', 'origin/feat');
    s.server('branch', '-D', 'feat');
    await s.h.repo.status();
    await fetchButton(); // prunes it
    await pull();
    assert.deepEqual(s.h.ui.errors, []);
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, '');
    assert.match(s.page.text('#pulldlg .phint'), /origin\/feat.*no longer exists/);
    assert.equal(pullButton().disabled, true);
  });

  test('an upstream deleted on the server that nobody has fetched yet: the pull finds out, says so and takes nothing', async () => {
    await start();
    s.h.t.git('push', '-q', '-u', 'origin', 'main:feat');
    s.h.t.git('checkout', '-q', '-b', 'feat', '--track', 'origin/feat');
    s.server('branch', '-D', 'feat');
    await s.h.repo.status();
    const before = s.h.t.git('rev-parse', 'HEAD');
    await pull();
    assert.equal(list('pullbranch').value, 'feat', 'the dialog cannot know');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /origin\/feat.*no longer exists/);
    assert.equal(s.h.t.git('rev-parse', 'HEAD'), before);
  });

  test('two choices in a row end on the second one: the answer to the first is not shown', async () => {
    await start();
    s.withRemote('backup');
    // backup/main is one commit ahead of main, origin/main is not
    s.h.t.git('commit', '-q', '--allow-empty', '-m', 'only on backup');
    s.h.t.git('push', '-q', 'backup', 'main');
    s.h.t.git('reset', '-q', '--hard', 'HEAD~1');
    await pull();
    const asks = () => s.h.posted.filter(m => m.type === 'ask' && m.question.kind === 'pull').length;
    const before = asks();
    s.page.select('#pullremote', 'backup');
    s.page.select('#pullremote', 'origin');
    await s.settle();
    assert.equal(asks(), before + 2, 'the host read backup, and then origin');
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, 'main');
    assert.match(s.page.text('#pulldlg .phint'), /as of the last fetch/, 'what origin/main would bring');
    assert.doesNotMatch(s.page.text('#pulldlg'), /\d new commit|Loading/);
    assert.equal(pullButton().disabled, false);
  });

  test('a choice that cannot be read leaves the dialog usable, with Pull off for that choice', async () => {
    await start();
    s.withRemote('backup');
    await pull();
    const real = s.h.svc.pullPreview.bind(s.h.svc);
    s.h.svc.pullPreview = async () => { throw new Error('the repository is unreadable'); };
    await s.select('#pullremote', 'backup');
    assert.equal(s.h.ui.errors.length, 1, 'the user hears why');
    assert.match(s.h.ui.errors[0], /unreadable/);
    assert.equal(list('pullbranch').value, 'main');
    assert.doesNotMatch(s.page.text('#pulldlg'), /Loading/, 'not stuck loading');
    assert.equal(pullButton().disabled, true);
    s.h.svc.pullPreview = real;
    await s.select('#pullremote', 'origin');
    assert.equal(pullButton().disabled, false, 'another choice works again');
  });

  test('closing the dialog while the host reads a choice ends the flow: it does not open again', async () => {
    await start();
    s.withRemote('backup');
    await pull();
    const real = s.h.svc.pullPreview.bind(s.h.svc);
    s.h.svc.pullPreview = async (...a: Parameters<typeof real>) => { await new Promise(r => setTimeout(r, 50)); return real(...a); };
    s.page.select('#pullremote', 'backup');
    await s.click('#pulldlg [data-pullact="close"]');
    await new Promise(r => setTimeout(r, 200));
    await s.settle();
    assert.equal(s.page.$('#pulldlg').hidden, true, 'it stays closed');
    assert.equal(s.page.sentOf('answer').at(-1)!.value, undefined, 'and the host that asked again was told to stop');
    assert.deepEqual(fetches, []);
  });

  test('"Pull into" on a remote branch opens the dialog with that branch', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'on dev', 'dev');
    await fetchButton();
    await s.type('#ref-filter', 'dev'); // opens every folder
    await s.rightClickAndChoose('#refs .ref[data-name="origin/dev"]', /^Pull into 'main'…$/);
    assert.equal(s.page.$('#pulldlg').hidden, false);
    assert.equal(list('pullremote').value, 'origin');
    assert.equal(list('pullbranch').value, 'dev');
    assert.match(s.page.text('#pulldlg'), /1 new commit since/);
    assert.deepEqual(s.h.ui.asked, [], 'no merge dialog');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(file('a.txt')[2], 'on dev');
    assert.deepEqual(s.h.ui.errors, []);
  });

  test('a branch checked out between the dialog and Pull: nothing is pulled', async () => {
    await start();
    s.colleaguePushes('a.txt', 3, 'from the colleague');
    await fetchButton();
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
    await pull();
    await s.select('#pullbranch', 'alien');
    assert.deepEqual(s.h.ui.errors, []);
    assert.match(s.page.text('#pulldlg'), /1 new commit since/);
    assert.equal(s.page.$('#pulldlg .phint').hidden, true, 'nothing to predict');
    await s.click('#pulldlg [data-pullact="pull"]');
    assert.equal(s.h.ui.errors.length, 1);
    assert.match(s.h.ui.errors[0], /unrelated histories/);
    assert.equal(file('a.txt')[0], 'mine', 'the change is where it was');
  });
});
