import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { JSDOM } from 'jsdom';

const { createRefState, createRefTree, buildTree }: { createRefState(deps: any): any; createRefTree(deps: any): any; buildTree(refs: any[]): any } = require('../../media/reftree.js');
const { ICONS, PROVIDERS } = require('../../media/icons.js');
const { esc } = require('../../media/diffhtml.js');
const { localBranchName } = require('../../media/menus.js');

const ref = (kind: string, name: string, hash: string, extra = {}) => ({ kind, name, hash, ...extra });
const t = (k: string, ...a: unknown[]) => `${k}(${a.join(',')})`;

function setup(saved?: any) {
  const saves: any[] = [];
  const state = createRefState({ saved, save: (st: any) => saves.push(st) });
  const tree = createRefTree({ t, ICONS, PROVIDERS, esc, localBranchName, state });
  /** The HTML of the groups as a document, to look into. */
  const page = (selectedRef: any = null) => new JSDOM(`<div id="refs">${tree.renderGroups(selectedRef)}</div>`).window.document;
  return { state, tree, saves, page };
}

const data = (refs: any[], extra = {}) => ({ refs, ...extra });

describe('reftree: the tree', () => {
  test('names with slashes become folders; a stash goes by the label from the host', () => {
    const root = buildTree([ref('remote', 'origin/feat/x', 'a'), ref('remote', 'origin/main', 'b'), ref('stash', 'On main: msg', 's', { label: 'msg', index: 0 })]);
    const origin = root.folders.get('origin');
    assert.deepEqual([...root.folders.keys()], ['origin']);
    assert.deepEqual(origin.items.map((i: any) => i.label), ['main']);
    assert.deepEqual(origin.folders.get('feat').items.map((i: any) => i.label), ['x']);
    assert.deepEqual(root.items.map((i: any) => i.label), ['msg'], 'a stash name with a colon and slashes is no path');
  });

  test('the groups list folders sorted, refs in the order they came, closed folders marked', () => {
    const { state, page } = setup();
    state.update(data([ref('head', 'zeta', 'a'), ref('head', 'b/two', 'b'), ref('head', 'alpha', 'c'), ref('head', 'a/one', 'd'), ref('tag', 'v1', 'a')]));
    const doc = page();
    const side = [...doc.querySelectorAll('.gtitle, .frow, .ref')].map(e => (e.textContent ?? '').trim());
    assert.deepEqual(side, ['Branches', 'a', 'one', 'b', 'two', 'zeta', 'alpha', 'Remotes', 'Tags', 'v1', 'Stashes']);
    assert.equal(doc.querySelector('.frow[data-key="Branches/a"]')?.parentElement?.classList.contains('collapsed'), true, 'folders start closed');
    assert.equal(doc.querySelector('.gtitle[data-key="Tags"]')?.parentElement?.classList.contains('collapsed'), true, 'Tags start closed');
    assert.equal(doc.querySelector('.gtitle[data-key="Branches"]')?.parentElement?.classList.contains('collapsed'), false);
    state.toggle('folder', 'Branches/a');
    assert.equal(page().querySelector('.frow[data-key="Branches/a"]')?.parentElement?.classList.contains('collapsed'), false, 'opened');
  });

  test('the current branch carries the tick, the selected ref the mark; the data of a ref sit on its entry', () => {
    const { state, page } = setup();
    state.update(data([ref('head', 'main', 'a1'), ref('head', 'dev', 'b2'), ref('tag', 'main', 'a1'), ref('stash', 'On main: x', 's3', { label: 'x', index: 2 })], { currentBranch: 'main' }));
    const doc = page({ kind: 'head', name: 'dev' });
    const main = doc.querySelector<HTMLElement>('.ref[data-kind="head"][data-name="main"]')!;
    assert.ok(main.classList.contains('current'));
    assert.match(main.textContent ?? '', /✓/);
    assert.equal(doc.querySelectorAll('.ref.current').length, 1, 'a tag of the same name is not current');
    assert.deepEqual([...doc.querySelectorAll<HTMLElement>('.ref.sel')].map(e => e.dataset.name), ['dev']);
    assert.deepEqual({ ...doc.querySelector<HTMLElement>('.ref[data-kind="stash"]')!.dataset }, { hash: 's3', name: 'On main: x', kind: 'stash', index: '2' });
    assert.equal(main.getAttribute('draggable'), 'true', 'branches can be dragged');
    assert.equal(doc.querySelector('.ref[data-kind="stash"]')?.getAttribute('draggable'), null, 'stashes cannot');
    assert.equal(page(null).querySelectorAll('.ref.sel').length, 0);
  });

  test('ahead and behind, the tooltip, the gone mark and the mark of the service', () => {
    const { state, page } = setup();
    state.update(data([
      ref('head', 'main', 'a', { ahead: 2, behind: 1, upstream: 'origin/main' }), ref('head', 'old', 'b', { gone: true, upstream: 'origin/old' }),
      ref('remote', 'origin/main', 'a'), ref('remote', 'other/main', 'a'), ref('stash', 'On main: x', 's', { label: 'x', index: 3 }),
    ], { providers: { origin: 'github' } }));
    state.toggle('folder', 'Remotes/origin');
    state.toggle('folder', 'Remotes/other');
    const doc = page();
    const main = doc.querySelector<HTMLElement>('.ref[data-name="main"]')!;
    assert.deepEqual([...main.querySelectorAll('.ab')].map(e => [e.textContent, e.getAttribute('title')]), [['2', 'aheadTip(2)'], ['1', 'behindTip(1)']]);
    assert.equal(main.getAttribute('title'), 'main → origin/main');
    const old = doc.querySelector('.ref[data-name="old"]')!;
    assert.equal(old.querySelector('.gone')?.getAttribute('title'), 'goneTip(origin/old)');
    assert.ok(old.querySelector('.gone-tri'));
    assert.equal(doc.querySelector('.ref[data-name="origin/main"] svg')?.getAttribute('viewBox'), '0 0 24 24', 'the logo');
    assert.equal(doc.querySelector('.ref[data-name="other/main"] svg')?.getAttribute('viewBox'), '0 0 16 16', 'the cloud');
    assert.equal(doc.querySelector('.ref[data-kind="stash"]')?.getAttribute('title'), 'stash@{3}: On main: x');
  });

  test('a filter shows only groups with matches, or says there are none', () => {
    const { state, page } = setup();
    state.update(data([ref('head', 'feat/login', 'a'), ref('tag', 'v1', 'a')]));
    state.setRefFilter('login');
    assert.deepEqual([...page().querySelectorAll('.gtitle, .ref')].map(e => (e.textContent ?? '').trim()), ['Branches', 'login']);
    state.setRefFilter('nothing');
    assert.equal(page().querySelector('.none')?.textContent, 'noMatches()');
  });

  test('the indentation goes on through the CSSOM, by depth', () => {
    const { state, tree } = setup();
    state.update(data([ref('head', 'a/b', 'x'), ref('head', 'c', 'y')]));
    const doc = new JSDOM(`<div id="refs">${tree.renderGroups(null)}</div>`).window.document;
    const el = doc.getElementById('refs')!;
    tree.indent(el);
    const pad = (s: string) => doc.querySelector<HTMLElement>(s)!.style.paddingLeft;
    assert.deepEqual([pad('.frow[data-key="Branches/a"]'), pad('.ref[data-name="a/b"]'), pad('.ref[data-name="c"]')], ['28px', '38px', '28px']);
  });
});

describe('reftree: open and closed', () => {
  test('tags start closed, everything else open; a toggle is kept', () => {
    const { state, saves } = setup();
    assert.deepEqual([state.groupOpen('Tags'), state.groupOpen('Branches'), state.folderOpen('Remotes/origin')], [false, true, false]);
    assert.equal(state.toggle('group', 'Tags'), true);
    assert.equal(state.toggle('folder', 'Remotes/origin'), true);
    assert.deepEqual([state.groupOpen('Tags'), state.folderOpen('Remotes/origin')], [true, true]);
    assert.deepEqual(saves.at(-1), { collapsed: [], expanded: ['Remotes/origin'] });
    state.toggle('folder', 'Remotes/origin');
    assert.equal(state.folderOpen('Remotes/origin'), false);
  });

  test('what the view kept is taken over', () => {
    const { state } = setup({ collapsed: ['Branches'], expanded: ['Remotes/origin'] });
    assert.deepEqual([state.groupOpen('Branches'), state.groupOpen('Tags'), state.folderOpen('Remotes/origin')], [false, true, true]);
  });

  test('a filter narrows each kind, ignoring case and spaces, opens everything and makes clicks do nothing', () => {
    const { state, saves } = setup();
    state.update(data([ref('head', 'main', 'a'), ref('head', 'feat/x', 'b'), ref('remote', 'origin/main', 'a')]));
    state.setRefFilter('  FEAT ');
    assert.equal(state.refFilter, 'feat');
    assert.deepEqual(state.refsOfKind('head').map((r: any) => r.name), ['feat/x']);
    assert.deepEqual(state.refsOfKind('remote'), []);
    assert.deepEqual([state.groupOpen('Tags'), state.folderOpen('any')], [true, true]);
    assert.equal(state.toggle('group', 'Tags'), false);
    assert.deepEqual(saves, []);
    state.setRefFilter('');
    assert.equal(state.groupOpen('Tags'), false);
    assert.equal(state.refsOfKind('head').length, 2);
  });

  test('reveal opens the group and every folder above a ref, and keeps that', () => {
    const { state, saves } = setup();
    state.reveal('Tags', 'release/2024/v1');
    assert.deepEqual([state.groupOpen('Tags'), state.folderOpen('Tags/release'), state.folderOpen('Tags/release/2024')], [true, true, true]);
    assert.deepEqual(saves.at(-1), { collapsed: [], expanded: ['Tags/release', 'Tags/release/2024'] });
  });

  test('the way to the current branch opens with the first data and on every switch; a folder closed by hand stays closed until then', () => {
    const { state, saves } = setup();
    state.update(data([], { currentBranch: 'feat/x' }));
    assert.deepEqual([state.folderOpen('Branches/feat'), state.folderOpen('Branches/fix')], [true, false]);
    assert.deepEqual(saves.at(-1), { collapsed: ['Tags'], expanded: ['Branches/feat'] });
    state.toggle('folder', 'Branches/feat');
    state.update(data([], { currentBranch: 'feat/x' }));
    assert.equal(state.folderOpen('Branches/feat'), false, 'a refresh leaves it closed');
    state.update(data([], { currentBranch: 'fix/deep/y' }));
    assert.deepEqual([state.folderOpen('Branches/fix'), state.folderOpen('Branches/fix/deep'), state.folderOpen('Branches/feat')], [true, true, false]);
    state.update(data([])); // detached
    state.update(data([], { currentBranch: 'feat/x' }));
    assert.equal(state.folderOpen('Branches/feat'), true, 'back to feat/x is a switch');
    assert.equal(state.groupOpen('Branches'), true);
  });

  test('forget: another repository opens the way again, even to a branch of the same name, and has no refs yet', () => {
    const { state } = setup();
    state.update(data([ref('head', 'feat/x', 'a')], { currentBranch: 'feat/x' }));
    state.toggle('folder', 'Branches/feat');
    state.forget();
    assert.deepEqual(state.refsOfKind('head'), []);
    assert.equal(state.data.currentBranch, undefined);
    state.update(data([], { currentBranch: 'feat/x' }));
    assert.equal(state.folderOpen('Branches/feat'), true);
  });
});

describe('reftree: double click and context menu', () => {
  const refs = [
    ref('head', 'main', 'a', { upstream: 'origin/main', ahead: 1 }), ref('remote', 'up/stream/feat/x', 'b'), ref('tag', 'v1', 'a'),
    ref('stash', 'On main: x', 's', { label: 'x', index: 2 }),
  ];
  const ds = (kind: string, name: string, hash: string, index = '') => ({ kind, name, hash, index });

  test('a branch is checked out, a remote branch by its local name, a stash applied, a tag left alone', () => {
    const { state, tree } = setup();
    state.update(data(refs, { currentBranch: 'main', remotes: ['up/stream', 'up'] }));
    assert.deepEqual(tree.dblclickMessage(ds('head', 'main', 'a')), { type: 'checkout', ref: 'main' });
    assert.deepEqual(tree.dblclickMessage(ds('remote', 'up/stream/feat/x', 'b')), { type: 'checkout', ref: 'feat/x' });
    assert.deepEqual(tree.dblclickMessage(ds('stash', 'On main: x', 's', '2')), { type: 'stashAction', action: 'apply', index: 2, name: 'On main: x', hash: 's' });
    assert.equal(tree.dblclickMessage(ds('tag', 'v1', 'a')), undefined);
  });

  test('the context menu gets what is known of the ref, the current branch and the remotes', () => {
    const { state, tree } = setup();
    state.update(data(refs, { currentBranch: 'main', remotes: ['origin'] }));
    assert.deepEqual(tree.menuArgs(ds('head', 'main', 'a')),
      { kind: 'head', name: 'main', hash: 'a', index: 0, upstream: 'origin/main', ahead: 1, currentBranch: 'main', remotes: ['origin'] });
    assert.deepEqual(tree.menuArgs(ds('stash', 'On main: x', 's', '2')),
      { kind: 'stash', name: 'On main: x', hash: 's', label: 'x', index: 2, currentBranch: 'main', remotes: ['origin'] });
    assert.deepEqual(tree.menuArgs(ds('tag', 'gone', 'z')), { kind: 'tag', name: 'gone', hash: 'z', index: 0, currentBranch: 'main', remotes: ['origin'] });
  });
});
