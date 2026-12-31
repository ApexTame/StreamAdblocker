interface ReactHook {
  memoizedState: unknown;
  next: ReactHook | null;
}

export interface ReactFiber {
  child: ReactFiber | null;
  memoizedProps: Record<string, unknown> | null;
  memoizedState: ReactHook | null;
  type: unknown;
  stateNode?: unknown;
  sibling: ReactFiber | null;
  alternate: ReactFiber | null;
}

type Render = (this: unknown, props: Record<string, unknown>) => unknown;

interface Match<Data> {
  key: string;
  data: Data;
}

interface WatchOptions<Data> {
  document: Document;
  /** Sees function and class components and `<video>` elements only. */
  identify: (fiber: ReactFiber) => Match<Data> | null;
  hook: (fiber: ReactFiber, data: Data) => () => void;
}

interface Subscriber {
  visit: (fiber: ReactFiber) => void;
  commit: () => void;
}

const MIN_SCAN_INTERVAL_MS = 200;
// Chat messages, pictures, and text never mount ad components, so they only trigger an
// occasional safety scan.
const MINOR_SCAN_INTERVAL_MS = 1_000;
const HIDDEN_MINOR_SCAN_INTERVAL_MS = 5_000;
// Long pages take longer to scan, so scanning never uses more than this share of the time.
const MAX_SCAN_SHARE = 1 / 20;
const CHAT_MESSAGES_ID = 'chatroom-messages';
const CHAT_MESSAGES_SELECTOR = `#${CHAT_MESSAGES_ID}`;
const rootKeyCache = new WeakMap<Document, string>();
const watchers = new WeakMap<Document, ReturnType<typeof createDocumentWatcher>>();

function readContainerFiber(node: Node, key: string): ReactFiber | null {
  const fiber = Reflect.get(node, key) as ReactFiber | undefined;
  if (!fiber) return null;
  return (fiber.stateNode as { current?: ReactFiber } | null)?.current ?? fiber;
}

function getReactRoot(doc: Document): ReactFiber | null {
  const cachedKey = rootKeyCache.get(doc);
  if (cachedKey) {
    const root = readContainerFiber(doc, cachedKey);
    if (root) return root;
    rootKeyCache.delete(doc);
  }

  const candidates: Node[] = [doc, doc.documentElement];
  if (doc.body) candidates.push(doc.body, ...doc.body.children);
  for (const node of candidates) {
    for (const key of Object.keys(node)) {
      if (!key.startsWith('__reactContainer$')) continue;
      const root = readContainerFiber(node, key);
      if (root) {
        if (node === doc) rootKeyCache.set(doc, key);
        return root;
      }
    }
  }
  return null;
}

function isPlainContent(node: Node): boolean {
  return node.nodeType === Node.TEXT_NODE || node instanceof HTMLImageElement;
}

function isMinorChange({ type, target, addedNodes, removedNodes }: MutationRecord): boolean {
  const element = target instanceof Element ? target : target.parentElement;
  if (element?.closest(CHAT_MESSAGES_SELECTOR)) return true;
  if (type === 'attributes') return target instanceof HTMLImageElement;
  return [...addedNodes, ...removedNodes].every(isPlainContent);
}

function createDocumentWatcher(doc: Document) {
  const subscribers = new Set<Subscriber>();
  let frame = 0;
  let timer = 0;
  let lastScanAt = 0;
  let lastScanMs = 0;
  let minorScanPending = false;

  const cancel = () => {
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
    minorScanPending = false;
  };

  // Traverse the React fiber tree once per scan and fan out to all active subscribers.
  const scan = () => {
    frame = 0;
    timer = 0;
    minorScanPending = false;
    lastScanAt = performance.now();

    const root = getReactRoot(doc);
    if (root) {
      // Kick mounts players and banners outside the message list, which SPA navigation can replace.
      const messages = doc.getElementById(CHAT_MESSAGES_ID);
      const stack: ReactFiber[] = [root];
      while (stack.length) {
        const fiber = stack.pop()!;
        if (messages && fiber.stateNode === messages) continue;
        // More than half of a page is other elements and wrappers, which no watcher looks for.
        if (typeof fiber.type === 'function' || fiber.type === 'video') {
          for (const sub of subscribers) sub.visit(fiber);
        }
        for (let child = fiber.child; child; child = child.sibling) stack.push(child);
      }
    }

    for (const sub of subscribers) sub.commit();
    lastScanMs = performance.now() - lastScanAt;
  };

  const schedule = (interval: number, minor = false) => {
    if (minorScanPending && !minor) cancel();
    if (frame || timer) return;
    minorScanPending = minor;
    const rest = Math.min(lastScanMs / MAX_SCAN_SHARE, MINOR_SCAN_INTERVAL_MS);
    const remaining = (interval && Math.max(interval, rest)) - (performance.now() - lastScanAt);
    if (remaining > 8) {
      timer = window.setTimeout(scan, Math.ceil(remaining));
    } else if (doc.hidden) {
      timer = window.setTimeout(scan, 16);
    } else {
      frame = requestAnimationFrame(scan);
    }
  };

  const observer = new MutationObserver((records) => {
    if (records.every(isMinorChange)) {
      schedule(doc.hidden ? HIDDEN_MINOR_SCAN_INTERVAL_MS : MINOR_SCAN_INTERVAL_MS, true);
    } else {
      schedule(MIN_SCAN_INTERVAL_MS);
    }
  });
  observer.observe(doc, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['id', 'data-testid', 'src'],
  });

  return {
    subscribe(sub: Subscriber): () => void {
      subscribers.add(sub);
      schedule(0);
      return () => {
        subscribers.delete(sub);
        if (subscribers.size) return;
        observer.disconnect();
        cancel();
        watchers.delete(doc);
      };
    },
  };
}

export function watchReactComponents<Data>({
  document: doc,
  identify,
  hook,
}: WatchOptions<Data>): () => void {
  let mounted = new Map<ReactFiber, { key: string; unhook: () => void }>();
  let next = new Map<ReactFiber, { key: string; unhook: () => void }>();

  const safeUnhook = (entry: { unhook: () => void }) => {
    try {
      entry.unhook();
    } catch {
      // Detached React components must not break sibling cleanup.
    }
  };

  let watcher = watchers.get(doc);
  if (!watcher) {
    watcher = createDocumentWatcher(doc);
    watchers.set(doc, watcher);
  }

  const unsubscribe = watcher.subscribe({
    visit(fiber) {
      try {
        const match = identify(fiber);
        if (!match) return;
        const prevKey = mounted.has(fiber) ? fiber : fiber.alternate;
        const previous = prevKey ? mounted.get(prevKey) : undefined;
        if (prevKey) mounted.delete(prevKey);
        if (previous?.key === match.key) {
          next.set(fiber, previous);
        } else {
          if (previous) safeUnhook(previous);
          next.set(fiber, {
            key: match.key,
            unhook: hook(fiber, match.data),
          });
        }
      } catch {
        // Ignore unexpected fiber shape changes from Kick deploys.
      }
    },
    commit() {
      const stale = mounted;
      mounted = next;
      next = stale;
      stale.forEach(safeUnhook);
      stale.clear();
    },
  });

  return () => {
    unsubscribe();
    mounted.forEach(safeUnhook);
    mounted.clear();
    next.clear();
  };
}

export function patchReactRenderer(
  fiber: ReactFiber,
  wrap: (original: Render) => Render,
): () => void {
  if (typeof fiber.type !== 'function') return () => undefined;
  const original = fiber.type as Render;
  const alternate = fiber.alternate;
  const wrapped = wrap(original);
  fiber.type = wrapped;
  if (alternate) alternate.type = wrapped;

  return () => {
    if (fiber.type === wrapped) fiber.type = original;
    if (alternate?.type === wrapped) alternate.type = original;
    const currentAlternate = fiber.alternate;
    if (currentAlternate && currentAlternate !== alternate && currentAlternate.type === wrapped) {
      currentAlternate.type = original;
    }
  };
}
