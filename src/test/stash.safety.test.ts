import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { FlowHarness } from './flowHarness';
import { handleRepoMessage } from '../window/messages';
import { t } from '../shared/i18n';
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

const read = (h: FlowHarness, rel: string) => readFileSync(path.join(h.t.dir, rel), 'utf8').replace(/\r\n/g, '\n');
const exists = (h: FlowHarness, rel: string) => existsSync(path.join(h.t.dir, rel));

// Stash actions hit the stash the user chose, also when the list has moved since the view was drawn.

/** Messages of all stashes, newest first. */
const stashes = (h: FlowHarness) => h.t.git('stash', 'list', '--format=%gs').split('\n').filter(Boolean);

/** The hash of the newest stash: what the view shows for stash@{0} while nothing else has been stashed. */
const topHash = (h: FlowHarness) => h.t.git('rev-parse', 'stash@{0}').trim();

/** A repo with one stash "old" that changes f.txt to "stashed". */
function withOldStash(): FlowHarness {
  const h = new FlowHarness();
  h.t.commitFile('f.txt', 'base\n');
  h.t.write('f.txt', 'stashed\n');
  h.t.git('stash', 'push', '-q', '-m', 'old');
  return h;
}

describe('snapshot on a clean working tree', () => {
  test('does not apply an older stash and does not add one', async () => {
    const h = withOldStash();
    try {
      await h.repo.status();
      h.ui.inputAnswer = 'snap';
      await handleRepoMessage({ type: 'action', action: 'snapshot' }, h.ctx).catch(() => undefined);
      assert.equal(h.t.git('status', '--porcelain'), '', 'working tree must stay clean');
      assert.deepEqual(stashes(h), ['On main: old']);
      assert.deepEqual(h.ui.notes, [t('noLocalChanges')], 'a hint, not an error');
    } finally { h.dispose(); }
  });
});

describe('stash actions while another stash appeared since the view was drawn', () => {
  /** The view shows "old" as stash@{0}; then a new stash "new" is pushed (terminal, autostash, other tool). */
  function staleView(): { h: FlowHarness; old: string } {
    const h = withOldStash();
    const old = topHash(h);
    h.t.write('g.txt', 'other\n');
    h.t.git('add', 'g.txt');
    h.t.git('stash', 'push', '-q', '-m', 'new');
    return { h, old };
  }

  test('drop deletes the stash the user chose', async () => {
    const { h, old } = staleView();
    try {
      await handleRepoMessage({ type: 'stashAction', action: 'drop', index: 0, name: 'On main: old', hash: old }, h.ctx).catch(() => undefined);
      assert.deepEqual(stashes(h), ['On main: new']);
    } finally { h.dispose(); }
  });

  test('apply applies the stash the user chose', async () => {
    const { h, old } = staleView();
    try {
      await handleRepoMessage({ type: 'stashAction', action: 'apply', index: 0, name: 'On main: old', hash: old }, h.ctx).catch(() => undefined);
      assert.equal(read(h, 'f.txt'), 'stashed\n');
      assert.ok(!exists(h, 'g.txt'), 'the other stash must not be applied');
    } finally { h.dispose(); }
  });

  test('rename renames the stash the user chose', async () => {
    const { h, old } = staleView();
    try {
      h.ui.inputAnswer = 'renamed';
      await handleRepoMessage({ type: 'stashAction', action: 'rename', index: 0, name: 'On main: old', hash: old }, h.ctx).catch(() => undefined);
      assert.deepEqual(stashes(h), ['On main: new', 'renamed']);
    } finally { h.dispose(); }
  });

  test('a stash pushed while the apply dialog is open: apply and delete hit the chosen one', async () => {
    const h = withOldStash();
    try {
      const old = topHash(h);
      // The dialog is open; meanwhile someone stashes, then the user ticks "delete" and applies
      h.ui.pickManyAnswer = items => {
        h.t.write('g.txt', 'other\n');
        h.t.git('add', 'g.txt');
        h.t.git('stash', 'push', '-q', '-m', 'new');
        return items;
      };
      await handleRepoMessage({ type: 'stashAction', action: 'apply', index: 0, name: 'On main: old', hash: old }, h.ctx).catch(() => undefined);
      assert.equal(read(h, 'f.txt'), 'stashed\n');
      assert.deepEqual(stashes(h), ['On main: new']);
    } finally { h.dispose(); }
  });

  test('a stash pushed while the delete question is open: the chosen one is deleted', async () => {
    const h = withOldStash();
    try {
      const old = topHash(h);
      h.ui.confirm = async () => {
        h.t.write('g.txt', 'other\n');
        h.t.git('add', 'g.txt');
        h.t.git('stash', 'push', '-q', '-m', 'new');
        return true;
      };
      await handleRepoMessage({ type: 'stashAction', action: 'drop', index: 0, name: 'On main: old', hash: old }, h.ctx).catch(() => undefined);
      assert.deepEqual(stashes(h), ['On main: new']);
    } finally { h.dispose(); }
  });
});

describe('apply with "delete stash" ticked', () => {
  test('drops the stash through the Git extension wrapper (error text, activity log), as the delete entry does', async () => {
    const h = withOldStash();
    try {
      h.ui.pickManyAnswer = items => items;
      await handleRepoMessage({ type: 'stashAction', action: 'apply', index: 0, name: 'On main: old', hash: topHash(h) }, h.ctx);
      assert.deepEqual(stashes(h), []);
      assert.equal(h.apiCalls, 1);
    } finally { h.dispose(); }
  });
});
