import type { ToWebview } from './protocol';

/**
 * A webview the controller sends to. `graph` is the panel with the whole view: only it shows questions and dialogs.
 * `refs` is a list of the refs and nothing more. `details` is the details pane of the graph view in a tab of its own:
 * it shows what the graph view has selected.
 */
export interface Surface {
  readonly kind: 'graph' | 'refs' | 'details';
  /** Whether the user can see it now; the controller reads on its own only while one can be seen. */
  readonly visible: boolean;
  post(msg: ToWebview): void;
  /** The title of its tab and the name of the repository shown, for a surface that has them. */
  setTitle?(title: string, repoName?: string): void;
}

/**
 * Who gets a message:
 * - `all`: every surface; the repositories.
 * - `trees`: the graph surfaces and the lists of the refs; a new branch (each tree marks it).
 * - `graph`: the graph surfaces; the whole data packet, questions, dialogs and what only the graph view acts on.
 * - `refs`: the lists of the refs; their part of the data packet.
 * - `details`: the details tabs; what the graph view has selected.
 * - `views`: the graph surfaces and the details tabs; the look of the diff toolbar, which both have.
 * - `origin`: the surface whose message is being answered; without one the graph surfaces. Only a graph or a details
 *   tab asks what these answer (REFS_TO_HOST_TYPES, DETAILS_TO_HOST_TYPES in protocol.ts).
 * - `originOrAll`: the same, but without one every surface (an error of a read concerns every view).
 * Each kind gets only its own types (`ToGraph`, `ToRefs`, `ToDetails`); routing.test.ts checks the table against them.
 */
export type Route = 'all' | 'trees' | 'graph' | 'refs' | 'details' | 'views' | 'origin' | 'originOrAll';

/** The rule of every message type; `satisfies` makes the compiler fail when a type of ToWebview has none. */
export const ROUTES = {
  repos: 'all', branchCreated: 'trees',
  data: 'graph', activity: 'graph', reveal: 'graph', detailsTab: 'graph', refsView: 'graph',
  ask: 'graph', checkoutInfo: 'graph', pullInfo: 'graph', pushResult: 'graph', conflicts: 'graph', recheck: 'graph',
  refsData: 'refs',
  selection: 'details',
  look: 'views',
  details: 'origin', fileDiff: 'origin', diff: 'origin', mergeInputs: 'origin', lastMessage: 'origin', recentMessages: 'origin', committed: 'origin',
  error: 'originOrAll',
} as const satisfies Record<ToWebview['type'], Route>;

/**
 * The surfaces `msg` goes to, in the order of `surfaces`. An origin that is no longer among them (detached while its
 * request ran) gets nothing, and nobody gets the answer in its place.
 */
export function targets(msg: ToWebview, surfaces: Iterable<Surface>, origin?: Surface): Surface[] {
  const all = [...surfaces];
  const of = (...kinds: Surface['kind'][]) => all.filter(s => kinds.includes(s.kind));
  const asker = all.filter(s => s === origin);
  switch (ROUTES[msg.type]) {
    case 'all': return all;
    case 'trees': return of('graph', 'refs');
    case 'graph': return of('graph');
    case 'refs': return of('refs');
    case 'details': return of('details');
    case 'views': return of('graph', 'details');
    case 'origin': return origin ? asker : of('graph');
    case 'originOrAll': return origin ? asker : all;
  }
}
