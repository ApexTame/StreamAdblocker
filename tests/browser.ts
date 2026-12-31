import type { TestContext } from 'node:test';
import type { TabStatus } from '../src/shared/types.ts';

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function installGlobals(t: TestContext, globals: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

// The shared API module keeps the same reference across bridge imports in one test file.
const bridgeApi = {};

export function mockBridge(t: TestContext, url: string, settings = {}) {
  const page = new EventTarget();
  const messages: { type: string; delta?: number; savedSec?: number }[] = [];
  const location = new URL(url);
  let receive: (message: object, sender: object, reply: (value: TabStatus) => void) => void;
  let change: (changes: object, area: string) => void;
  installGlobals(t, {
    window: Object.assign(page, { top: page, postMessage() {}, clearTimeout, setTimeout: () => 1 }),
    location,
    CSS: { escape: (value: string) => value },
    document: Object.assign(new EventTarget(), {
      documentElement: { toggleAttribute() {} },
      querySelector: () => null,
      querySelectorAll: () => [],
    }),
    chrome: Object.assign(bridgeApi, {
      runtime: {
        id: 'fixture',
        sendMessage: async (message: (typeof messages)[number]) => {
          messages.push(message);
          return true;
        },
        onMessage: { addListener: (listener: typeof receive) => (receive = listener) },
        onConnect: { addListener() {} },
      },
      storage: {
        local: { get: async (defaults: object) => ({ ...defaults, ...settings }) },
        onChanged: { addListener: (listener: typeof change) => (change = listener) },
      },
    }),
  });
  return {
    messages,
    location,
    read: (options: { quick?: boolean; badgeOnly?: boolean } = {}) =>
      new Promise<TabStatus>((resolve) =>
        receive({ type: 'counters', ...options }, { id: 'fixture' }, resolve),
      ),
    change: (changes: object) => change(changes, 'local'),
    post: (data: unknown) =>
      page.dispatchEvent(
        Object.assign(new Event('message'), { source: page, origin: location.origin, data }),
      ),
  };
}

// Subclass per fixture so hooks installed on the prototype never reach another test.
export class MockXhr extends EventTarget {
  static DONE = 4;
  readyState = 0;
  status = 0;
  responseType: XMLHttpRequestResponseType = '';
  responseURL = '';
  sends = 0;
  private body = '';
  private parsed: unknown;

  trackEvents(): string[] {
    const events: string[] = [];
    for (const type of ['readystatechange', 'load', 'loadend']) {
      this.addEventListener(type, () => events.push(type));
    }
    return events;
  }

  open(_method: string, url: string) {
    this.readyState = 1;
    this.status = 0;
    this.responseURL = url;
    this.body = '';
    this.parsed = null;
  }

  send() {
    this.sends++;
  }

  finish(text: string, status = 200) {
    this.status = status;
    this.readyState = 4;
    this.body = text;
    if (this.responseType === 'json') this.parsed = JSON.parse(text);
    if (this.responseType === 'arraybuffer') this.parsed = new TextEncoder().encode(text).buffer;
    this.dispatchEvent(new Event('readystatechange'));
  }

  abort() {
    this.status = this.readyState = 0;
  }

  get responseText() {
    if (this.responseType && this.responseType !== 'text')
      throw new DOMException('Invalid responseType');
    return this.body;
  }

  get response(): unknown {
    return this.responseType && this.responseType !== 'text' ? this.parsed : this.body;
  }
}
