import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import { parseDiff } from '../diff';
import {
  DETAILS_TO_HOST_TYPES, REFS_TO_HOST_TYPES, TO_DETAILS_TYPES, TO_GRAPH_TYPES, TO_HOST_TYPES, TO_REFS_TYPES, TO_WEBVIEW_TYPES, diffPayload, isToHost, sanitizeLook, sanitizeRevealTarget, sanitizeSelection,
} from '../protocol';
import { DETAILS_SCRIPTS, MAIN_SCRIPTS, REFS_SCRIPTS } from '../webviewAssets';

const read = (rel: string) => readFileSync(path.join(__dirname, rel), 'utf8');
const mainJs = read('../../media/main.js');
const unique = (xs: string[]) => [...new Set(xs)].sort();
const matches = (src: string, re: RegExp) => unique([...src.matchAll(re)].map(m => m[1]));

describe('diffPayload', () => {
  const raw = [
    'diff --git a/f b/f', 'index 1..2 100644', '--- a/f', '+++ b/f',
    '@@ -1,2 +1,2 @@ ctx', ' same', '-old', '+new',
    '@@ -10 +10 @@', '-x', '+y',
  ].join('\n');

  test('keeps header and lines of every hunk, drops the raw patch text, passes the binary flag through', () => {
    const p = diffPayload(parseDiff(raw));
    assert.equal(p.binary, false, 'text');
    assert.deepEqual(p.hunks.map(h => h.header), ['@@ -1,2 +1,2 @@ ctx', '@@ -10 +10 @@'], 'text');
    assert.deepEqual(p.hunks[0].lines.map(l => l.t + l.text), [' same', '-old', '+new'], 'text');
    for (const h of p.hunks) assert.deepEqual(Object.keys(h).sort(), ['header', 'lines'], 'text');
    const bin = diffPayload(parseDiff('diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ'));
    assert.equal(bin.binary, true, 'binary');
    assert.deepEqual(bin.hunks, [], 'binary');
  });
});

describe('sanitizeLook', () => {
  test('keeps a valid look, including the whole file (null), and falls back on anything else', () => {
    assert.deepEqual(sanitizeLook({ ws: true, eol: true, wrap: false, iws: true, ctx: 10 }), { ws: true, eol: true, wrap: false, iws: true, ctx: 10 }, 'valid');
    assert.equal(sanitizeLook({ ctx: null }).ctx, null, 'whole file');
    assert.deepEqual(sanitizeLook(undefined), { ws: false, eol: false, wrap: false, iws: false, ctx: 3 }, 'nothing stored');
    assert.deepEqual(sanitizeLook({ ws: 'yes', wrap: 1, ctx: -2 }), { ws: false, eol: false, wrap: false, iws: false, ctx: 3 }, 'wrong types');
    assert.equal(sanitizeLook({ ctx: 2.5 }).ctx, 3, 'not whole');
    assert.equal(sanitizeLook({ ctx: 1e9 }).ctx, 100000, 'too many');
  });
});

describe('sanitizeRevealTarget', () => {
  test('keeps a ref or a view with their known fields only, and drops anything else', () => {
    assert.deepEqual(sanitizeRevealTarget({ kind: 'ref', refKind: 'stash', name: 'parked', hash: 'abc', extra: 1 }), { kind: 'ref', refKind: 'stash', name: 'parked', hash: 'abc' });
    assert.deepEqual(sanitizeRevealTarget({ kind: 'view', view: 'changes', x: 2 }), { kind: 'view', view: 'changes' });
    assert.equal(sanitizeRevealTarget({ kind: 'view', view: 'details' }), undefined, 'unknown view');
    assert.equal(sanitizeRevealTarget({ kind: 'ref', refKind: 'note', name: 'n', hash: 'h' }), undefined, 'unknown kind of ref');
    assert.equal(sanitizeRevealTarget({ kind: 'ref', refKind: 'head', name: 'main' }), undefined, 'no hash');
    assert.equal(sanitizeRevealTarget({ kind: 'ref', refKind: 'head', name: 1, hash: 'h' }), undefined, 'a name that is no string');
    assert.equal(sanitizeRevealTarget(undefined), undefined);
  });
});

describe('isToHost', () => {
  test('accepts known types and rejects everything else', () => {
    assert.equal(isToHost({ type: 'commit', message: 'm', amend: false }), true);
    assert.equal(isToHost({ type: 'nope' }), false);
    assert.equal(isToHost({}), false);
    assert.equal(isToHost(null), false);
    assert.equal(isToHost('commit'), false);
    assert.equal(isToHost(undefined), false);
  });
});

describe('contract with the scripts of the main view', () => {
  test('main.js handles exactly the messages the host can send to the graph view', () => {
    const start = mainJs.indexOf("window.addEventListener('message'");
    const end = mainJs.indexOf('// ---------- Toolbar');
    assert.ok(start > -1 && end > start, 'message handler not found in main.js');
    const handled = matches(mainJs.slice(start, end), /case '(\w+)'/g);
    assert.deepEqual(handled, unique(TO_GRAPH_TYPES));
  });

  test('the types of the graph, of a list of the refs and of the details tab make up those of ToWebview; refsData is the lists\' only', () => {
    assert.deepEqual(unique(TO_WEBVIEW_TYPES), unique([...TO_GRAPH_TYPES, ...TO_REFS_TYPES, ...TO_DETAILS_TYPES]));
    assert.ok(!TO_GRAPH_TYPES.includes('refsData') && TO_REFS_TYPES.includes('refsData'));
    assert.ok(!TO_REFS_TYPES.includes('data'));
    assert.ok(!TO_DETAILS_TYPES.includes('refsData') && !TO_DETAILS_TYPES.includes('data'));
  });

  test('a status event that leaves the lists alone still has the diff read again: only its content may have changed', () => {
    assert.match(read('../../src/controller.ts'), /if \(sig === this\.lastSig\) \{ if \(!listsSent\) this\.post\(\{ type: 'recheck' \}\); return; \}/);
    assert.match(mainJs, /case 'recheck': local\.load\(selection\.target\(\)\); break;/);
  });

  test('the panel builds its own packet: it tells the view about the remotes the same way as readSnapshot', () => {
    assert.match(read('../../src/controller.ts'), /buildSnapshot\(\{[^}]*\.\.\.remoteFields\(s\.remotes\)/);
  });

  test('the refresh button asks Git for the status first: repo.state only follows it with a delay', () => {
    assert.match(read('../../src/controller.ts'), /case 'refresh': this\.logCache = undefined; this\.lastSig = undefined; await this\.repo\?\.status\(\); this\.refresh\(\); return;/);
  });

  test('both sides name the repository: the view stamps every message in one place, and drops answers about another one first', () => {
    assert.equal(mainJs.match(/acquireVsCodeApi\(\)/g)?.length, 1, 'one handle to the host');
    assert.match(mainJs, /postMessage: \([^)]*\) => vscodeApi\.postMessage\(shownRoot === undefined \? m : \{ root: shownRoot, \.\.\.m \}\)/);
    const handler = mainJs.slice(mainJs.indexOf("window.addEventListener('message'"));
    assert.ok(handler.indexOf('!sameRoot(m.root, shownRoot)') < handler.indexOf('switch (m.type)'), 'the check comes before any case');
    for (const media of MAIN_SCRIPTS.filter(f => f !== 'main.js')) {
      assert.doesNotMatch(read(`../../media/${media}`), /acquireVsCodeApi/, `${media} posts through main.js`);
    }
    const controller = read('../../src/controller.ts');
    assert.match(controller, /for \(const surface of to\) surface\.post\(\{ \.\.\.msg, root: repo\?\.rootUri\.fsPath \}\)/, 'the controller stamps its answers');
    assert.equal(controller.match(/surface\.post\(/g)?.length, 2, 'all of them go through post()');
    assert.match(controller, /private post\(msg: ToWebview, .*, to = targets\(msg, this\.surfaces, origin\.getStore\(\)\)\)/, 'post() sends where routing.ts says');
    assert.doesNotMatch(controller, /postMessage\(/, 'the controller sends through its surface only');
    assert.equal(read('../../src/panel.ts').match(/webview\.postMessage\(/g)?.length, 1, 'the panel hands the surface on, nothing of its own');
  });

  test('every message the scripts of the main view send is part of ToHost', () => {
    const sent = unique(MAIN_SCRIPTS.flatMap(f => {
      const src = read(`../../media/${f}`);
      return [...matches(src, /\bpost(?:Message)?\(\{ type: '(\w+)'/g), ...matches(src, /\bsend\('(\w+)'\)/g)];
    }));
    assert.ok(sent.length > 10, `only ${sent.length} send sites found, regex out of date?`);
    const unknown = sent.filter(t => !TO_HOST_TYPES.includes(t));
    assert.deepEqual(unknown, [], 'the scripts send types missing in ToHost');
  });
  test('the objects the tree and the menus build for the host are of types in ToHost (not only the literal send sites)', () => {
    const built = unique(['reftree.js', 'menus.js'].flatMap(f => matches(read(`../../media/${f}`), /\{ type: '(\w+)'/g)));
    assert.ok(built.length > 10, `only ${built.length} found, regex out of date?`);
    assert.deepEqual(built.filter(t => !TO_HOST_TYPES.includes(t)), []);
  });
  // That the host handles every type is checked by the compiler (messages.ts) and by messages.test.ts
});

describe('contract with the scripts of the details tab', () => {
  const view = read('../../media/detailsview.js');
  const paneJs = read('../../media/detailspane.js');

  test('detailsview.js handles exactly the messages the host can send to a details tab', () => {
    const start = view.indexOf("window.addEventListener('message'");
    const end = view.indexOf('function showRepo');
    assert.ok(start > -1 && end > start, 'message handler not found in detailsview.js');
    assert.deepEqual(matches(view.slice(start, end), /case '(\w+)'/g), unique(TO_DETAILS_TYPES));
  });

  test('only detailsview.js talks to the host; it stamps every message as main.js does and drops answers about another repository first', () => {
    assert.equal(view.match(/acquireVsCodeApi\(\)/g)?.length, 1, 'one handle to the host');
    for (const media of DETAILS_SCRIPTS.filter(f => f !== 'detailsview.js')) {
      assert.doesNotMatch(read(`../../media/${media}`), /acquireVsCodeApi/, `${media} posts through detailsview.js`);
    }
    assert.match(view, /postMessage: \([^)]*\) => vscodeApi\.postMessage\(shownRoot === undefined \? m : \{ root: shownRoot, \.\.\.m \}\)/);
    const handler = view.slice(view.indexOf("window.addEventListener('message'"));
    assert.ok(handler.indexOf('!sameRoot(m.root, shownRoot)') > -1 && handler.indexOf('!sameRoot(m.root, shownRoot)') < handler.indexOf('switch (m.type)'), 'the check comes before any case');
  });

  test('what the tab, the pane and the menu of a file send is all a details tab may send', () => {
    const menus = read('../../media/menus.js');
    const fileMenu = menus.slice(menus.indexOf('function detailFile('), menus.indexOf('function changes('));
    const sent = unique([
      ...matches(view, /\{ type: '(\w+)'/g), ...matches(paneJs, /\{ type: '(\w+)'/g), ...matches(fileMenu, /\{ type: '(\w+)'/g),
      ...matches(read('../../media/details.js'), /\{ type: '(\w+)'/g), ...matches(read('../../media/look.js'), /\{ type: '(\w+)'/g),
    ]);
    assert.ok(sent.includes('ready') && sent.includes('openDiff') && sent.includes('fileDiff') && sent.includes('saveLook') && sent.includes('reveal'), `only ${sent} found, regex out of date?`);
    assert.deepEqual(sent.filter(t => !DETAILS_TO_HOST_TYPES.includes(t as never)), []);
  });

  test('the graph view draws its pane with the module of the tab, not with a copy of its own', () => {
    assert.match(mainJs, /createDetailsPane\(\{/);
    assert.doesNotMatch(mainJs, /class="hashlink copy"|class="ftitle"|data-look="\$\{id\}"/, 'HTML of the pane in main.js');
  });

  test('the tab selects nothing and acts on nothing: a selection, a dialog or a change of the repository is no message it may send', () => {
    for (const type of ['selection', 'openDetails', 'closeDetails', 'checkout', 'answer', 'stage', 'commit', 'selectRepo', 'refresh', 'loadDiff'] as const) {
      assert.ok(!DETAILS_TO_HOST_TYPES.includes(type), type);
    }
  });
});

describe('sanitizeSelection', () => {
  test('keeps a commit or a stash with its known fields only, and makes anything else none', () => {
    assert.deepEqual(sanitizeSelection({ hash: 'abc', extra: 1 }), { hash: 'abc' });
    assert.deepEqual(sanitizeSelection({ hash: 'abc', stash: true, index: 2 }), { hash: 'abc', stash: true, index: 2 });
    assert.deepEqual(sanitizeSelection({ hash: 'abc', stash: 'yes', index: -1 }), { hash: 'abc' }, 'wrong types');
    assert.deepEqual(sanitizeSelection({ hash: 'abc', index: 1.5 }), { hash: 'abc' }, 'not whole');
    assert.equal(sanitizeSelection({ hash: '' }), null);
    assert.equal(sanitizeSelection({ hash: 3 }), null);
    assert.equal(sanitizeSelection(null), null);
  });

  test('a reveal of a commit (a parent clicked in the details tab) keeps its hash only', () => {
    assert.deepEqual(sanitizeRevealTarget({ kind: 'commit', hash: 'abc', name: 'x' }), { kind: 'commit', hash: 'abc' });
    assert.equal(sanitizeRevealTarget({ kind: 'commit' }), undefined);
    assert.equal(sanitizeRevealTarget({ kind: 'commit', hash: '' }), undefined);
  });
});

describe('contract with the scripts of the view of the refs', () => {
  const view = read('../../media/refsview.js');

  test('refsview.js handles exactly the messages the host can send to a list of the refs', () => {
    const start = view.indexOf("window.addEventListener('message'");
    const end = view.indexOf('// ---------- Tree');
    assert.ok(start > -1 && end > start, 'message handler not found in refsview.js');
    assert.deepEqual(matches(view.slice(start, end), /case '(\w+)'/g), unique(TO_REFS_TYPES));
  });

  test('only refsview.js talks to the host; it stamps every message as main.js does and drops answers about another repository first', () => {
    assert.equal(view.match(/acquireVsCodeApi\(\)/g)?.length, 1, 'one handle to the host');
    for (const media of REFS_SCRIPTS.filter(f => f !== 'refsview.js')) {
      assert.doesNotMatch(read(`../../media/${media}`), /acquireVsCodeApi/, `${media} posts through refsview.js`);
    }
    assert.match(view, /postMessage: \([^)]*\) => vscodeApi\.postMessage\(shownRoot === undefined \? m : \{ root: shownRoot, \.\.\.m \}\)/);
    const handler = view.slice(view.indexOf("window.addEventListener('message'"));
    assert.ok(handler.indexOf('!sameRoot(m.root, shownRoot)') > -1 && handler.indexOf('!sameRoot(m.root, shownRoot)') < handler.indexOf('switch (m.type)'), 'the check comes before any case');
  });

  test('what the view, its double click and the menus it shows send is all a list of the refs may send', () => {
    const tree = read('../../media/reftree.js');
    const dblclick = tree.slice(tree.indexOf('function dblclickMessage'), tree.indexOf('function menuArgs'));
    const menus = read('../../media/menus.js');
    // The menus of a ref, a stash and a dropped branch (`stash`, `ref`, `dropBranch`), up to the menu of a commit
    const refMenus = menus.slice(menus.indexOf('function stash('), menus.indexOf('function commit('));
    // "Delete" picks its type from a table by the kind of ref
    const table = [...refMenus.matchAll(/const type = \{([^}]*)\}/g)].flatMap(m => matches(m[1], /'(\w+)'/g));
    const sent = unique([
      ...matches(view, /\{ type: '(\w+)'/g), ...matches(dblclick, /\{ type: '(\w+)'/g), ...matches(refMenus, /\{ type: '(\w+)'/g), ...table,
    ]);
    assert.ok(sent.length > 15 && sent.includes('deleteRemoteBranch') && sent.includes('reveal'), `only ${sent} found, regex out of date?`);
    assert.deepEqual(sent.filter(t => !REFS_TO_HOST_TYPES.includes(t as never)), []);
  });
});
