import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import * as path from 'path';
import { ActivityLog } from '../window/activityLog';
import { Dispatcher, currentAction, recordCommand, viaApi, type DispatchHost } from '../window/dispatch';
import type { MessageCtx } from '../window/messages';
import type { ToHost, ToWebview } from '../window/protocol';

const root = path.resolve('repo-a');
const other = path.resolve('repo-b');

/** A host that notes everything the dispatcher asks of it; `svc` is what the handlers of the messages work with. */
function setup(svc: Record<string, unknown> = {}, opts: Partial<DispatchHost<string>> = {}) {
  const calls = { dropped: [] as string[], failed: [] as string[], posted: [] as ToWebview[], own: [] as string[], window: [] as string[], refresh: 0, refreshInAction: [] as boolean[] };
  const host: DispatchHost<string> = {
    shown: () => ({ repo: 'repo', root }),
    dropped: title => { calls.dropped.push(title); },
    own: async m => { calls.own.push(m.type); return m.type === 'copy' || m.type === 'refresh'; },
    window: async m => { calls.window.push(m.type); return m.type === 'openFile' ? 'done' : m.type === 'interactiveRebase' ? 'refresh' : undefined; },
    ctx: () => ({ svc, api: viaApi, post: (m: ToWebview) => { calls.posted.push(m); } } as unknown as MessageCtx),
    post: m => { calls.posted.push(m); },
    failed: message => { calls.failed.push(message); },
    refresh: () => { calls.refresh++; calls.refreshInAction.push(!!currentAction.getStore()); },
    ...opts,
  };
  const dispatcher = new Dispatcher(host, new ActivityLog());
  return { calls, dispatcher };
}

const resolve = (stamp?: string): ToHost => ({ type: 'resolveUsing', paths: ['a.txt'], side: 'ours', ...(stamp && { root: stamp }) });

describe('a message that was stamped for another repository', () => {
  test('is dropped before anything runs; a warning only where it would have changed something', async () => {
    let ran = 0;
    const { calls, dispatcher } = setup({ resolveUsing: async () => { ran++; }, details: async () => { ran++; return {}; } });
    await dispatcher.receive(resolve(other));
    assert.deepEqual(calls.dropped, ['Resolve using ours'], 'warned');
    await dispatcher.receive({ type: 'details', hash: 'abc', root: other });
    assert.deepEqual(calls.dropped, ['Resolve using ours'], 'a read is dropped without a warning');
    assert.equal(ran, 0, 'a handler ran');
    assert.deepEqual([calls.own, calls.window, calls.refresh, calls.posted], [[], [], 0, []], 'nothing else happened');
    assert.deepEqual(dispatcher.activity.entries, [], 'no entry in the log');
  });

  test('is run when the stamp is the shown repository, in another spelling too; unbound types pass whatever the stamp', async () => {
    let ran = 0;
    const { calls, dispatcher } = setup({ resolveUsing: async () => { ran++; } });
    await dispatcher.receive(resolve(root));
    await dispatcher.receive(resolve(root + path.sep));
    assert.equal(ran, 2, 'run');
    await dispatcher.receive({ type: 'copy', text: 'x', root: other });
    assert.deepEqual(calls.own, ['resolveUsing', 'resolveUsing', 'copy'], 'an unbound type reaches the controller');
    assert.deepEqual(calls.dropped, []);
  });

  test('adding and closing a repository are not about the one shown: `closeRepo` names its own, `addRepo` none', async () => {
    const { calls, dispatcher } = setup();
    await dispatcher.receive({ type: 'closeRepo', root: other }); // the view shows `root`, the one to close is `other`
    await dispatcher.receive({ type: 'addRepo', root });
    await dispatcher.receive({ type: 'addRepo', root: other });
    assert.deepEqual(calls.dropped, []);
    assert.deepEqual(calls.own, ['closeRepo', 'addRepo', 'addRepo'], 'all three reach the controller whatever the stamp');
  });
});

describe('an action', () => {
  test('runs once, is logged with the commands it ran, and the state is read afterwards, outside the action', async () => {
    const { calls, dispatcher } = setup({
      resolveUsing: async () => { assert.ok(currentAction.getStore(), 'the recorder is set while it runs'); recordCommand(['checkout', '--ours', 'a.txt'], 'out', '', true); recordCommand(['status'], '', '', true); },
    });
    await dispatcher.receive(resolve());
    assert.equal(calls.refresh, 1, 'read once');
    assert.deepEqual(calls.refreshInAction, [false], 'the reading is not part of the action');
    const [entry, ...more] = dispatcher.activity.entries;
    assert.equal(more.length, 0);
    assert.deepEqual([entry.title, entry.subtitle, entry.ok, entry.repo], ['Resolve using ours', 'a.txt', true, 'repo-a']);
    assert.deepEqual(entry.commands.map(c => c.command), ['git checkout --ours a.txt'], 'only what changes something');
    assert.deepEqual(calls.posted.map(m => m.type), ['activity'], 'the view hears of the entry');
  });

  test('through the Git extension API is logged as such; a cancelled one leaves no entry but is read afterwards too', async () => {
    const { calls, dispatcher } = setup({ resolveUsing: async () => { await viaApi(Promise.resolve()); } });
    await dispatcher.receive(resolve());
    assert.equal(dispatcher.activity.entries[0].viaApi, true);
    const quiet = setup({ resolveUsing: async () => {} });
    await quiet.dispatcher.receive(resolve());
    assert.deepEqual(quiet.dispatcher.activity.entries, []);
    assert.deepEqual([quiet.calls.posted, quiet.calls.refresh], [[], 1]);
    assert.equal(calls.refresh, 1);
  });

  test('that fails is logged with its error, the user is told, no `error` reply (it is no read), and the state is read anyway', async () => {
    const { calls, dispatcher } = setup({ resolveUsing: async () => { throw new Error('boom'); } });
    await dispatcher.receive(resolve());
    assert.deepEqual(calls.failed, ['boom']);
    assert.deepEqual(calls.posted.map(m => m.type), ['activity']);
    assert.deepEqual([dispatcher.activity.entries[0].ok, dispatcher.activity.entries[0].error], [false, 'boom']);
    assert.equal(calls.refresh, 1);
  });
});

describe('a message that only reads', () => {
  test('is answered by its handler and followed by no refresh, and is not logged', async () => {
    const { calls, dispatcher } = setup({ details: async () => ({ hash: 'abc' }) });
    await dispatcher.receive({ type: 'details', hash: 'abc' });
    assert.deepEqual(calls.posted.map(m => m.type), ['details']);
    assert.equal(calls.refresh, 0);
    assert.deepEqual(dispatcher.activity.entries, []);
  });

  test('that fails is answered with `error`, so that the view stops waiting; the user is told and the state is read', async () => {
    const { calls, dispatcher } = setup({ details: async () => { throw new Error('no such commit'); } });
    await dispatcher.receive({ type: 'details', hash: 'abc' });
    assert.deepEqual(calls.failed, ['no such commit']);
    assert.deepEqual(calls.posted, [{ type: 'error', message: 'no such commit' }]);
    assert.equal(calls.refresh, 1);
  });
});

describe('what the host takes itself', () => {
  test('a message of the views is no business of the repository: no handler, no refresh', async () => {
    const { calls, dispatcher } = setup();
    await dispatcher.receive({ type: 'refresh' });
    assert.deepEqual([calls.own, calls.window, calls.refresh], [['refresh'], [], 0]);
  });

  test('a window message is taken without a refresh, or with one; with no repository shown it is not asked at all', async () => {
    const { calls, dispatcher } = setup();
    await dispatcher.receive({ type: 'openFile', path: 'a.txt' });
    assert.equal(calls.refresh, 0, 'done');
    await dispatcher.receive({ type: 'interactiveRebase', hash: 'abc' });
    assert.equal(calls.refresh, 1, 'refresh');
    const bare = setup({}, { shown: () => undefined });
    await bare.dispatcher.receive({ type: 'openFile', path: 'a.txt' });
    await bare.dispatcher.receive(resolve());
    assert.deepEqual([bare.calls.own, bare.calls.window, bare.calls.refresh], [['openFile', 'resolveUsing'], [], 0]);
  });
});

describe('logged', () => {
  test('names the repository the action started in, as given, and passes the error on', async () => {
    const { calls, dispatcher } = setup();
    await assert.rejects(dispatcher.logged({ title: 'Interactive rebase' }, async () => { recordCommand(['rebase', 'x'], '', 'conflict', false); throw new Error('stopped'); }, other), /stopped/);
    assert.deepEqual([dispatcher.activity.entries[0].repo, dispatcher.activity.entries[0].error], ['repo-b', 'stopped']);
    assert.deepEqual(calls.posted.map(m => m.type), ['activity']);
  });
});
