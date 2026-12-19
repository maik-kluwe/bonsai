import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import * as path from 'path';
import { WebviewPage } from './dom';
import { sameRoot as hostSameRoot } from '../shared/paths';

const { createRepoStamp, sameRoot }: { createRepoStamp(deps: any): any; sameRoot(a?: string, b?: string): boolean } = require('../../media/repostamp.js');

describe('repostamp: the root of the repository on screen', () => {
  function setup() {
    const sent: any[] = [];
    return { sent, stamp: createRepoStamp({ post: (m: any) => sent.push(m) }) };
  }

  test('a message is stamped with the root once a repository is shown, and sent as it is before', () => {
    const { sent, stamp } = setup();
    stamp.post({ type: 'ready' });
    stamp.enter('/r/a');
    stamp.post({ type: 'pull' });
    stamp.post({ type: 'stage', root: 'explicit' });
    assert.deepEqual(sent, [{ type: 'ready' }, { root: '/r/a', type: 'pull' }, { type: 'stage', root: 'explicit' }]);
  });

  test('a message is accepted when it names no repository or the one on screen, in any spelling', () => {
    const { stamp } = setup();
    assert.equal(stamp.accepts({ type: 'look' }), true, 'nothing named');
    assert.equal(stamp.accepts({ root: '/r/a' }), false, 'nothing on screen yet');
    stamp.enter('/r/a');
    assert.deepEqual([{ root: '/r/a' }, { root: '/r/a/' }, { root: '/r/b' }].map(m => stamp.accepts(m)), [true, true, false]);
  });

  test('the first repos is the first, another repository a switch, the same one again (also respelt) changes nothing', () => {
    const { stamp } = setup();
    assert.deepEqual([stamp.enter('/r/a'), stamp.root], ['first', '/r/a']);
    assert.deepEqual([stamp.enter('/r/a'), stamp.root], ['same', '/r/a']);
    assert.deepEqual([stamp.enter('/r/a/'), stamp.root], ['same', '/r/a'], 'the spelling on screen stays');
    assert.deepEqual([stamp.enter('/r/b'), stamp.root], ['switch', '/r/b']);
  });

  test('no repository at all (undefined) is the first one, and the same one again', () => {
    const { stamp } = setup();
    assert.equal(stamp.enter(undefined), 'first');
    assert.equal(stamp.enter(undefined), 'same');
    assert.equal(stamp.enter('/r/a'), 'switch');
  });
});

describe('repostamp: the rule of src/shared/paths.ts', () => {
  // [a, b, path flavour of the host], for pairs that both sides must judge alike
  const pairs: [string | undefined, string | undefined, typeof path.win32][] = [
    ['c:\\Work\\repo', 'C:\\work\\repo\\', path.win32],
    ['C:\\work\\repo', 'C:\\work\\repo', path.win32],
    ['C:\\work\\repo', 'C:\\work\\other', path.win32],
    ['C:\\work\\repo\\\\', 'C:\\work\\repo', path.win32],
    ['C:\\work\\repo', 'D:\\work\\repo', path.win32],
    ['\\\\Server\\Share\\Repo', '\\\\server\\share\\repo\\', path.win32],
    ['\\\\server\\share\\a', '\\\\server\\share\\b', path.win32],
    ['/r/a/', '/r/a', path.posix],
    ['/r/a//', '/r/a', path.posix],
    ['/r/A', '/r/a', path.posix],
    ['/r/a', '/r/b', path.posix],
    [undefined, '/r/a', path.posix],
    ['/r/a', undefined, path.posix],
    [undefined, undefined, path.posix],
  ];

  test('the webview and the host call two roots the same repository in the same cases', () => {
    for (const [a, b, p] of pairs) assert.equal(sameRoot(a, b), hostSameRoot(a, b, p), `${a} ~ ${b} (${p === path.win32 ? 'win32' : 'posix'})`);
  });
});

describe('repostamp: in the pages', () => {
  const elsewhere = path.join(path.sep === '\\' ? 'C:\\' : '/', 'work', 'elsewhere');

  test('the graph view stamps what it sends with the repository it shows and drops what is about another', () => {
    const page = new WebviewPage();
    const repos = (root: string) => ({ type: 'repos' as const, repos: [{ root, name: 'r' }], selected: root });
    page.send(repos(elsewhere));
    page.click('#refresh');
    assert.deepEqual(page.sent.at(-1), { root: elsewhere, type: 'refresh' });
    page.send({ type: 'error', message: 'not ours', root: path.join(elsewhere, 'other') } as any);
    assert.equal(page.$('#error').hidden, true, 'an error of another repository');
    page.send({ type: 'error', message: 'ours', root: elsewhere } as any);
    assert.equal(page.text('#error span'), 'ours');
    assert.deepEqual(page.errors, []);
  });

  test('the details tab stamps what it sends and drops what is about another repository', () => {
    const page = new WebviewPage(undefined, 'details');
    page.send({ type: 'repos', repos: [{ root: elsewhere, name: 'r' }], selected: elsewhere });
    page.send({ type: 'error', message: 'not ours', root: path.join(elsewhere, 'other') } as any);
    assert.equal(page.$('#error').hidden, true, 'an error of another repository');
    page.send({ type: 'error', message: 'ours', root: elsewhere + path.sep } as any);
    assert.equal(page.text('#error span'), 'ours', 'the same repository in another spelling');
    page.send({ type: 'selection', selection: { hash: 'abc1234' }, root: elsewhere } as any);
    assert.ok(page.sent.some(m => m.root === elsewhere && m.type !== 'ready'), 'asks for the commit, stamped');
    assert.deepEqual(page.errors, []);
  });
});
