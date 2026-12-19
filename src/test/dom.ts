import { readFileSync } from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { Script } from 'vm';
import { JSDOM } from 'jsdom';
import { pageHtml } from '../views/pageHtml';
import { rebasePageHtml } from '../views/rebaseDialog';
import { refsViewHtml } from '../views/refsViewHtml';
import { detailsViewHtml } from '../views/detailsViewHtml';
import { DETAILS_SCRIPTS, MAIN_SCRIPTS, REBASE_SCRIPTS, REFS_SCRIPTS } from '../views/webviewAssets';
import type { ToHost, ToWebview } from '../window/protocol';

const MEDIA = path.join(__dirname, '..', '..', 'media');

/**
 * The real main view in a DOM without a browser: the page of `pageHtml` and the scripts of media/, run as the webview runs them.
 * Nothing is laid out (every box is 0 px, except the window of the graph list), so it answers "what does the view say and do", not "how does it look".
 * `send` plays a message of the host, `sent` holds what the view posted back.
 */
export class WebviewPage {
  readonly dom: JSDOM;
  /** Messages the view posted to the host, oldest first. */
  readonly sent: ToHost[] = [];
  /** Errors the scripts threw; a test that cares looks here. */
  readonly errors: string[] = [];

  /**
   * @param onPost called for every message the view posts, as the host receives it
   * @param kind the main view, the view of the refs (refsview.js), the details tab (detailsview.js), or the window of
   *   the interactive rebase (whose messages are not `ToHost`: read `sent` with care)
   */
  /** What the view keeps with `vscode.setState`; it survives a reload of the page, as in VS Code. */
  state: Record<string, unknown> | undefined;

  /**
   * @param savedState what an earlier page of the same panel kept: the view finds it with `getState` when it starts
   */
  constructor(onPost?: (m: ToHost) => void, kind: 'main' | 'rebase' | 'refs' | 'details' = 'main', savedState?: Record<string, unknown>) {
    this.state = savedState;
    const markup = kind === 'main'
      ? pageHtml({ nonce: 'test', cspSource: 'vscode-resource:', css: 'main.css', uri: f => f, gravatar: false })
      : kind === 'refs'
        ? refsViewHtml({ nonce: 'test', cspSource: 'vscode-resource:', css: 'main.css', uri: f => f })
        : kind === 'details'
          ? detailsViewHtml({ nonce: 'test', cspSource: 'vscode-resource:', css: 'main.css', uri: f => f })
          : rebasePageHtml({ nonce: 'test', cspSource: 'vscode-resource:', css: 'rebasedlg.css', uri: f => f });
    this.dom = new JSDOM(
      markup.replace(/<script[^>]*src=[^>]*><\/script>/g, ''),
      { runScripts: 'outside-only', pretendToBeVisual: true },
    );
    const w = this.dom.window as unknown as Record<string, unknown> & Window;
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToHost) => { const copy = JSON.parse(JSON.stringify(m)) as ToHost; this.sent.push(copy); onPost?.(copy); }, getState: () => this.state, setState: (s: Record<string, unknown>) => { this.state = JSON.parse(JSON.stringify(s)); } });
    w.addEventListener('error', e => this.errors.push(String((e as ErrorEvent).error ?? (e as ErrorEvent).message)));
    // main.js leans on browser features jsdom does not have
    w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    this.dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    // A window to look through: 800 x 480 px, the graph as tall as its spacer says. Nothing else is laid out.
    const list = this.document.getElementById('list');
    if (list) Object.defineProperties(list, {
      clientWidth: { value: 800 }, clientHeight: { value: 480 },
      scrollHeight: { get: () => parseFloat(this.document.getElementById('spacer')!.style.height) || 0 },
    });
    for (const file of kind === 'main' ? MAIN_SCRIPTS : kind === 'refs' ? REFS_SCRIPTS : kind === 'details' ? DETAILS_SCRIPTS : REBASE_SCRIPTS) {
      // Run with the file's URL as its name, so `make coverage` can attribute the executed lines to media/<file>
      const full = path.join(MEDIA, file);
      new Script(readFileSync(full, 'utf8'), { filename: pathToFileURL(full).href }).runInContext(this.dom.getInternalVMContext());
    }
  }

  get document(): Document { return this.dom.window.document; }

  /** The host sends a message; the view handles it synchronously. */
  send(msg: ToWebview | { type: string }): void {
    this.dom.window.dispatchEvent(new this.dom.window.MessageEvent('message', { data: msg }));
  }

  /** The element (typed with `$<HTMLInputElement>(…)` when the test needs its properties), or a clear failure: a selector that matches nothing is a mistake in the test, not a result. */
  $<T extends HTMLElement = HTMLElement>(selector: string): T {
    const el = this.document.querySelector<T>(selector);
    if (!el) throw new Error(`nothing matches ${selector}`);
    return el;
  }

  /**
   * Drags the mouse from one element to another: the text between them is selected as a browser would, then the button
   * is let go over the second.
   */
  dragSelect(from: string, to: string): void {
    const { window } = this.dom, a = this.$(from), b = this.$(to);
    a.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, clientX: 10, clientY: 10 }));
    const range = window.document.createRange();
    range.setStart(a, 0);
    range.setEnd(b, b.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    b.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, clientX: 200, clientY: 60 }));
  }

  /** A click; `init.detail: 2` is the second click of a double click. */
  click(selector: string, init: MouseEventInit = {}): void {
    if (!Object.keys(init).length) { this.$(selector).click(); return; }
    this.$(selector).dispatchEvent(new this.dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  }

  /** Set the value of a field and tell the view, as typing does. */
  type(selector: string, value: string): void {
    const el = this.$<HTMLInputElement>(selector);
    el.value = value;
    el.dispatchEvent(new this.dom.window.Event('input', { bubbles: true }));
  }

  /** Choose an entry of a list (`<select>`), as the user does: the field takes the focus, then the value changes. */
  select(selector: string, value: string): void {
    const el = this.$<HTMLSelectElement>(selector);
    if (![...el.options].some(o => o.value === value)) throw new Error(`${selector} offers no ${value}: ${[...el.options].map(o => o.value).join(', ')}`);
    el.focus();
    el.value = value;
    el.dispatchEvent(new this.dom.window.Event('change', { bubbles: true }));
  }

  key(selector: string, key: string, init: KeyboardEventInit = {}): void {
    this.$(selector).dispatchEvent(new this.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  }

  rightClick(selector: string): void {
    const el = this.$(selector);
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new this.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left, clientY: r.top }));
  }

  /** Drag one element onto another: dragstart, dragover and drop, with the data transfer object the view looks at. */
  drag(from: string, onto: string): void {
    const transfer = { effectAllowed: 'none', dropEffect: 'none', data: {} as Record<string, string>, setData(k: string, v: string) { this.data[k] = v; }, getData(k: string) { return this.data[k] ?? ''; } };
    const fire = (el: HTMLElement, type: string) => {
      const e = new this.dom.window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: transfer });
      Object.assign(e, { clientX: 10, clientY: 10 });
      el.dispatchEvent(e);
    };
    const source = this.$(from), target = this.$(onto);
    fire(source, 'dragstart');
    fire(target, 'dragover');
    fire(target, 'drop');
    fire(source, 'dragend');
  }

  /** The rows of the graph as text, in order. */
  rows(): string[] {
    return [...this.document.querySelectorAll('.row')].map(r => (r.textContent ?? '').replace(/\s+/g, ' ').trim());
  }

  /** The messages of one type that the view posted, without the stamp of the repository on screen (`root`; `sent` keeps it). */
  sentOf<T extends ToHost['type']>(type: T): Extract<ToHost, { type: T }>[] {
    return this.sent.filter((m): m is Extract<ToHost, { type: T }> => m.type === type)
      .map(m => { if (m.type === 'selectRepo' || m.type === 'closeRepo') return m; const { root: _stamp, ...rest } = m; return rest as typeof m; });
  }

  /** What a user would read: the visible text of an element, spaces folded. */
  text(selector: string): string {
    return (this.$(selector).textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * The rules of the real main.css that apply to an element (jsdom loads no style sheet of the page; the first call puts
   * main.css in). Only what the rules say: nothing is laid out, so sizes stay unknown.
   */
  css(selector: string): CSSStyleDeclaration {
    if (!this.document.getElementById('test-css')) {
      const style = this.document.createElement('style');
      style.id = 'test-css';
      style.textContent = readFileSync(path.join(MEDIA, 'main.css'), 'utf8');
      this.document.head.append(style);
    }
    return this.dom.window.getComputedStyle(this.$(selector));
  }

  close(): void { this.dom.window.close(); }
}
