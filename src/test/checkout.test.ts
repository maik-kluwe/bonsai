import { afterEach, describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { CHECKOUT_STASH_KEY, runCheckout } from '../window/flows';
import { Prompts } from '../window/prompts';
import type { ToWebview } from '../window/protocol';
import { FlowHarness } from './flowHarness';

// The checkout as one flow on the host: prepare, ask, apply. The conversation is scripted (`h.ui.checkoutAnswer`), so
// what the user could do while the dialog is open (delete the branch, change files) happens inside the answer.

let h: FlowHarness;
afterEach(() => h?.dispose());

/** main with the files a.txt and b.txt; branch "other" has a different a.txt; a.txt has a local change. */
async function repoWithChanges() {
  h = new FlowHarness();
  const { t } = h;
  t.write('a.txt', 'one\ntwo\n'); t.write('b.txt', 'b\n'); t.commit('base');
  t.git('branch', 'same');
  t.git('checkout', '-q', '-b', 'other'); t.write('a.txt', 'ONE\ntwo\n'); t.commit('other');
  t.git('checkout', '-q', 'main');
  t.write('a.txt', 'one\ntwo\nlocal\n');
  await h.repo.status();
}
const branch = () => h.t.git('branch', '--show-current').trim();
const read = (file: string) => readFileSync(path.join(h.t.dir, file), 'utf8').replaceAll('\r', '');

describe('runCheckout', () => {
  test('without local changes, on the branch itself and with unmerged files it switches or lets Git speak, and asks nothing', async () => {
    h = new FlowHarness();
    h.t.write('a.txt', 'one\n'); h.t.commit('base');
    h.t.git('branch', 'other');
    await h.repo.status();
    await runCheckout(h.ctx, 'other');
    assert.equal(branch(), 'other');

    h.t.write('a.txt', 'changed\n');
    await h.repo.status();
    await runCheckout(h.ctx, 'other'); // already there
    assert.deepEqual(h.ui.asked, []);
    assert.equal(read('a.txt'), 'changed\n');
  });

  test('with local changes it asks what the user sees: the ref, the count, what the other side has differently; Git refuses what would overwrite', async () => {
    await repoWithChanges();
    await assert.rejects(runCheckout(h.ctx, 'other'), /overwritten/);
    assert.deepEqual(h.ui.asked, ['checkout: other']);
    assert.deepEqual({ ref: h.ui.checkoutInfo!.ref, changes: h.ui.checkoutInfo!.changes, overwritten: h.ui.checkoutInfo!.overwritten }, { ref: 'other', changes: 1, overwritten: ['a.txt'] });
    assert.equal(branch(), 'main');
  });

  test('"keep" takes the changes along; "stash" switches and brings them back and is remembered; "discard" is not remembered', async () => {
    await repoWithChanges();
    h.ui.checkoutAnswer = () => 'keep';
    await runCheckout(h.ctx, 'same');
    assert.equal(branch(), 'same');
    assert.match(read('a.txt'), /local/);
    assert.equal(h.ui.checkoutInfo!.stash, false);
    assert.equal(h.memory.get(CHECKOUT_STASH_KEY), false);

    h.ui.checkoutAnswer = () => 'stash';
    await runCheckout(h.ctx, 'other');
    assert.equal(branch(), 'other');
    assert.equal(read('a.txt'), 'ONE\ntwo\nlocal\n');
    assert.equal(h.t.git('stash', 'list'), '');
    assert.equal(h.memory.get(CHECKOUT_STASH_KEY), true);

    await runCheckout(h.ctx, 'main');
    assert.equal(h.ui.checkoutInfo!.stash, true, 'offered again next time');

    h.ui.checkoutAnswer = () => 'discard';
    await runCheckout(h.ctx, 'other');
    assert.equal(h.t.git('status', '--porcelain'), '');
    assert.equal(h.memory.get(CHECKOUT_STASH_KEY), true, 'discard leaves the remembered choice alone');
  });

  test('a cancelled question does nothing: no switch, no stash, nothing remembered', async () => {
    await repoWithChanges();
    h.ui.checkoutAnswer = () => undefined;
    await runCheckout(h.ctx, 'same');
    assert.equal(branch(), 'main');
    assert.match(read('a.txt'), /local/);
    assert.equal(h.t.git('stash', 'list'), '');
    assert.equal(h.memory.has(CHECKOUT_STASH_KEY), false);
    assert.deepEqual(h.ui.errors, []);
  });

  test('the branch vanished while the dialog was open: the error is shown by the caller and the changes are back where they were', async () => {
    await repoWithChanges();
    h.ui.checkoutAnswer = () => { h.t.git('branch', '-D', 'same'); return 'stash'; };
    await assert.rejects(runCheckout(h.ctx, 'same'));
    assert.equal(branch(), 'main');
    assert.equal(read('a.txt'), 'one\ntwo\nlocal\n');
    assert.equal(h.t.git('stash', 'list'), '', 'the stash was put back');
  });

  test('the changes are gone when the answer comes: nothing is lost and the choice is still carried out', async () => {
    await repoWithChanges();
    h.ui.checkoutAnswer = () => { h.t.git('checkout', '-q', '--', 'a.txt'); return 'stash'; };
    await runCheckout(h.ctx, 'other');
    assert.equal(branch(), 'other');
    assert.equal(read('a.txt'), 'ONE\ntwo\n');
    assert.equal(h.t.git('stash', 'list'), '');
  });
});

describe('the question of a checkout in Prompts', () => {
  const info = { ref: 'other', changes: 1, overwritten: [] as string[], stash: false };
  const prompts = () => {
    const asked: Extract<ToWebview, { type: 'ask' }>[] = [];
    return { p: new Prompts(m => asked.push(m as (typeof asked)[number])), asked };
  };

  test('is answered with the index of the mode; anything else, a cancel or a late answer is no answer', async () => {
    const { p, asked } = prompts();
    const ask = () => p.ui.checkout(info);
    let q = ask();
    assert.deepEqual(asked[0].question, { kind: 'checkout', info });
    p.answer(asked[0].id, [1]);
    assert.equal(await q, 'stash');
    q = ask(); p.answer(asked[1].id, [2]);
    assert.equal(await q, 'discard');
    q = ask(); p.answer(asked[2].id, [3]);
    assert.equal(await q, undefined, 'an index there is no mode for');
    q = ask(); p.answer(asked[3].id);
    assert.equal(await q, undefined, 'cancelled');

    q = ask();
    p.cancel(); // the repository was switched, or the page loads anew
    assert.equal(await q, undefined);
    p.answer(asked[4].id, [2]); // the dialog of the old repository answers late
    q = ask();
    p.answer(asked[4].id, [2]);
    assert.equal(p.open, true, 'the answer to an older question is dropped');
    p.answer(asked[5].id, [0]);
    assert.equal(await q, 'keep');
  });

  test('a second checkout replaces the first: the first gives up, only the second is carried out', async () => {
    await repoWithChanges();
    const { p, asked } = prompts();
    const ctx = { ...h.ctx, ui: Object.assign(h.ui, p.ui) };
    const first = runCheckout(ctx, 'same');
    await until(() => asked.length === 1);
    const second = runCheckout(ctx, 'other');
    await until(() => asked.length === 2);
    await first;
    assert.equal(branch(), 'main', 'the first did nothing');
    p.answer(asked[0].id, [0]); // a click in the window of the first, which the view has not closed yet
    assert.equal(branch(), 'main');
    p.answer(asked[1].id, [1]);
    await second;
    assert.equal(branch(), 'other');
    assert.equal(read('a.txt'), 'ONE\ntwo\nlocal\n');
  });
});

async function until(done: () => boolean) {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(done(), 'in time');
}
