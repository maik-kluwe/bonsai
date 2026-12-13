import { describe, test } from 'node:test';
import { strict as assert } from 'assert';
import { DETAILS_TO_HOST_TYPES, REFS_TO_HOST_TYPES, TO_DETAILS_TYPES, TO_GRAPH_TYPES, TO_REFS_TYPES, TO_WEBVIEW_TYPES, type ToHost, type ToWebview } from '../protocol';
import { ROUTES, targets, type Surface } from '../routing';

const surface = (kind: Surface['kind'], name: string): Surface & { name: string } => ({ kind, name, visible: true, post() {} });
const names = (list: Surface[]) => list.map(s => (s as Surface & { name: string }).name);

const graph = surface('graph', 'graph');
const graph2 = surface('graph', 'graph2');
const refs = surface('refs', 'refs');
const refs2 = surface('refs', 'refs2');
const all = [graph, refs, graph2, refs2];

/** A message of this type; `targets` looks at nothing but the type. */
const msg = (type: ToWebview['type']) => ({ type }) as ToWebview;

describe('targets: which surfaces a message of the controller goes to', () => {
  test('every type of ToWebview has a rule', () => {
    assert.deepEqual(Object.keys(ROUTES).sort(), [...TO_WEBVIEW_TYPES].sort());
  });

  test('the repositories go to all surfaces, whoever asked', () => {
    assert.deepEqual(names(targets(msg('repos'), all)), ['graph', 'refs', 'graph2', 'refs2']);
    assert.deepEqual(names(targets(msg('repos'), all, refs)), ['graph', 'refs', 'graph2', 'refs2'], 'with an origin');
  });

  test('the data packet goes to the graph surfaces, its part with the refs to the lists, whoever asked', () => {
    for (const origin of [undefined, graph, refs]) {
      assert.deepEqual(names(targets(msg('data'), all, origin)), ['graph', 'graph2'], `data from ${origin?.kind}`);
      assert.deepEqual(names(targets(msg('refsData'), all, origin)), ['refs', 'refs2'], `refsData from ${origin?.kind}`);
    }
  });

  test('each kind of surface gets only the types it knows (ToGraph, ToRefs)', () => {
    const knows = (s: Surface) => (s.kind === 'graph' ? TO_GRAPH_TYPES : TO_REFS_TYPES);
    for (const type of TO_WEBVIEW_TYPES) {
      // A list asks nothing that an `origin` answer is about (below); a graph or no origin may stand behind any message
      const origins = ROUTES[type as ToWebview['type']] === 'origin' ? [undefined, graph, graph2] : [undefined, graph, graph2, refs, refs2];
      for (const origin of origins) {
        for (const s of targets(msg(type as ToWebview['type']), all, origin)) assert.ok(knows(s).includes(type), `${type} to ${(s as Surface & { name: string }).name}`);
      }
    }
    assert.deepEqual([...TO_REFS_TYPES].sort(), ['branchCreated', 'error', 'refsData', 'repos']);
  });

  test('the requests an answer to the asker belongs to are none a list of the refs may send', () => {
    const request: Record<string, string> = {
      details: 'details', fileDiff: 'fileDiff', diff: 'loadDiff', mergeInputs: 'mergeInputs', lastMessage: 'lastMessage', recentMessages: 'recentMessages', committed: 'commit',
    };
    const answers = Object.entries(ROUTES).filter(([, route]) => route === 'origin').map(([type]) => type);
    assert.deepEqual(answers.sort(), Object.keys(request).sort());
    for (const type of answers) assert.ok(!REFS_TO_HOST_TYPES.includes(request[type] as ToHost['type']), `${type} answers ${request[type]}`);
  });

  test('a new branch goes to all surfaces, whoever asked: each tree marks it', () => {
    assert.deepEqual(names(targets(msg('branchCreated'), all)), ['graph', 'refs', 'graph2', 'refs2']);
    assert.deepEqual(names(targets(msg('branchCreated'), all, refs)), ['graph', 'refs', 'graph2', 'refs2'], 'from refs');
  });

  test('questions, dialogs, the activity log, the look of the diff and the recheck go to the graph surfaces only, also when a list view asked', () => {
    for (const type of ['ask', 'checkoutInfo', 'pullInfo', 'pushResult', 'conflicts', 'recheck', 'reveal', 'activity', 'look'] as const) {
      assert.deepEqual(names(targets(msg(type), all)), ['graph', 'graph2'], type);
      assert.deepEqual(names(targets(msg(type), all, refs)), ['graph', 'graph2'], `${type} from refs`);
      assert.deepEqual(names(targets(msg(type), [refs, refs2], refs)), [], `${type} without a graph`);
    }
  });

  test('an answer goes to the surface that asked; without one to the graph surfaces', () => {
    for (const type of ['details', 'fileDiff', 'diff', 'mergeInputs', 'lastMessage', 'recentMessages', 'committed'] as const) {
      assert.deepEqual(names(targets(msg(type), all, refs)), ['refs'], `${type} from refs`);
      assert.deepEqual(names(targets(msg(type), all, graph2)), ['graph2'], `${type} from the second graph`);
      assert.deepEqual(names(targets(msg(type), all)), ['graph', 'graph2'], `${type} without an origin`);
      assert.deepEqual(names(targets(msg(type), [refs, refs2])), [], `${type} without an origin and without a graph`);
    }
  });

  test('an error goes to the surface whose request failed; one of a read to all surfaces', () => {
    assert.deepEqual(names(targets(msg('error'), all, refs)), ['refs']);
    assert.deepEqual(names(targets(msg('error'), all)), ['graph', 'refs', 'graph2', 'refs2']);
  });

  test('a surface that is gone gets the answer to its request no more, and nobody else gets it instead', () => {
    const attached = [graph, refs2];
    assert.deepEqual(names(targets(msg('details'), attached, refs)), []);
    assert.deepEqual(names(targets(msg('error'), attached, refs)), []);
  });

  test('without surfaces nothing goes anywhere', () => {
    for (const type of TO_WEBVIEW_TYPES) assert.deepEqual(targets(msg(type as ToWebview['type']), [], graph), [], type);
  });

  test('takes any iterable, such as the Set of the controller', () => {
    assert.deepEqual(names(targets(msg('repos'), new Set([refs, graph]))), ['refs', 'graph']);
  });
});

describe('targets with a details tab', () => {
  const details = surface('details', 'details');
  const details2 = surface('details', 'details2');
  const every = [graph, refs, details, graph2, details2];

  test('each kind of surface gets only the types it knows (ToGraph, ToRefs, ToDetails), whoever asked', () => {
    const knows = (s: Surface) => (s.kind === 'graph' ? TO_GRAPH_TYPES : s.kind === 'refs' ? TO_REFS_TYPES : TO_DETAILS_TYPES);
    for (const type of TO_WEBVIEW_TYPES) {
      // A list asks nothing an `origin` answer is about, a details tab only the details and the diff of a file; a graph or
      // no origin may stand behind any message
      const answer = ROUTES[type as ToWebview['type']] === 'origin';
      const origins = answer ? [undefined, graph, ...(['details', 'fileDiff'].includes(type) ? [details] : [])] : [undefined, graph, refs, details];
      for (const origin of origins) {
        for (const s of targets(msg(type as ToWebview['type']), every, origin)) assert.ok(knows(s).includes(type), `${type} to ${(s as Surface & { name: string }).name}`);
      }
    }
    assert.deepEqual([...TO_DETAILS_TYPES].sort(), ['details', 'error', 'fileDiff', 'look', 'repos', 'selection']);
  });

  test('the selection goes to the details tabs only, the look to the graphs and the tabs, a new branch to the trees', () => {
    for (const origin of [undefined, graph, refs, details]) {
      assert.deepEqual(names(targets(msg('selection'), every, origin)), ['details', 'details2'], `selection from ${origin?.kind}`);
      assert.deepEqual(names(targets(msg('look'), every, origin)), ['graph', 'details', 'graph2', 'details2'], `look from ${origin?.kind}`);
      assert.deepEqual(names(targets(msg('branchCreated'), every, origin)), ['graph', 'refs', 'graph2'], `branchCreated from ${origin?.kind}`);
      assert.deepEqual(names(targets(msg('repos'), every, origin)), ['graph', 'refs', 'details', 'graph2', 'details2'], `repos from ${origin?.kind}`);
      assert.deepEqual(names(targets(msg('detailsTab'), every, origin)), ['graph', 'graph2'], `detailsTab from ${origin?.kind}`);
      assert.deepEqual(names(targets(msg('refsView'), every, origin)), ['graph', 'graph2'], `refsView from ${origin?.kind}`);
    }
  });

  test('the answers to what a details tab asked go to it, and not to the graph', () => {
    for (const type of ['details', 'fileDiff', 'error'] as const) {
      assert.deepEqual(names(targets(msg(type), every, details2)), ['details2'], type);
      assert.deepEqual(names(targets(msg(type), every, graph)), ['graph'], `${type} of the graph`);
    }
    assert.deepEqual(names(targets(msg('details'), [graph, details2], details)), [], 'a tab that is gone');
  });

  test('of the requests an answer to the asker belongs to, a details tab may send only those of the details and of a file diff', () => {
    const request: Record<string, ToHost['type']> = {
      details: 'details', fileDiff: 'fileDiff', diff: 'loadDiff', mergeInputs: 'mergeInputs', lastMessage: 'lastMessage', recentMessages: 'recentMessages', committed: 'commit',
    };
    const answers = Object.entries(ROUTES).filter(([, route]) => route === 'origin').map(([type]) => type);
    assert.deepEqual(answers.filter(type => DETAILS_TO_HOST_TYPES.includes(request[type])).sort(), ['details', 'fileDiff']);
  });
});
