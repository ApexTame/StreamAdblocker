import { hasSessionHeaders, postGql, type GqlHeaders } from '../../../api/Twitch/gql.ts';
import { addBounded, setBounded } from '../../../shared/bounded.ts';
import { isRecord } from '../../../shared/record.ts';
import { isActivity, type Activity } from '../../../shared/types.ts';
import { channelFromUrl, isChannelName } from '../channel.ts';
import type { Catalog } from '../playback/playback.ts';
import { classifyWorkerTarget, extractImportedUrls } from './compat.ts';
import type { NativeXhrMethods } from './xhrBlock.ts';

const MAX_INSPECT_BLOB_BYTES = 2 * 1024 * 1024;
const PATCHED_BLOB_TTL_MS = 10_000;
const SOURCE_REVOKE_GRACE_MS = 1_000;

function playbackPayload(body: unknown): object | undefined {
  if (typeof body !== 'string' || body.length > 4096) return;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return;
  }
  if (!isRecord(payload)) return;
  const { operationName, query, variables, extensions } = payload;
  if (
    typeof query === 'string' &&
    /^query \{ user\(login: "\w{1,25}"\) \{ stream \{ archiveVideo /.test(query)
  )
    return { query };
  if (
    !isRecord(variables) ||
    typeof variables.playerType !== 'string' ||
    typeof variables.platform !== 'string'
  )
    return;
  const { isLive, isVod, login, vodID } = variables;
  const live = isLive === true && isVod === false && isChannelName(login);
  const vod =
    isVod === true && isLive === false && typeof vodID === 'string' && /^\d+$/.test(vodID);
  if (!live && !vod) return;
  if (
    operationName === 'PlaybackAccessToken_Template' &&
    typeof query === 'string' &&
    query.startsWith('query PlaybackAccessToken_Template(')
  ) {
    return { operationName, variables, query };
  }
  if (
    operationName === 'PlaybackAccessToken' &&
    isRecord(extensions) &&
    isRecord(extensions.persistedQuery)
  ) {
    const { version, sha256Hash } = extensions.persistedQuery;
    if (version === 1 && typeof sha256Hash === 'string' && /^[a-f0-9]{64}$/.test(sha256Hash)) {
      return { operationName, variables, extensions: { persistedQuery: { version, sha256Hash } } };
    }
  }
}

interface WorkerHookOptions {
  workerSource: string;
  nativeFetch: typeof window.fetch;
  xhr: NativeXhrMethods;
  catalog: Catalog;
  getState: () => { bypass: boolean; vod: boolean; revision: number };
  headers: GqlHeaders;
  isBypassed: (channel: string) => boolean;
  onActivity: (activity: Activity) => void;
  onAdBlocked: (kind: 'csai') => void;
}

export interface WorkerHookHandle {
  broadcastState: () => void;
  updatePolicy: (channel: string, allowed: boolean) => void;
  dispose: () => void;
}

export function installWorkerHook({
  workerSource,
  nativeFetch,
  xhr,
  catalog,
  getState,
  headers,
  isBypassed,
  onActivity,
  onAdBlocked,
}: WorkerHookOptions): WorkerHookHandle {
  const workers = new Map<
    Worker,
    { dispose: () => void; channels: Set<string>; port: MessagePort }
  >();
  const blobSources = new Map<string, Blob>();
  const pendingRevokes = new Map<string, number>();
  const pendingSourceEvictions = new Map<string, number>();
  const nativeCreateUrl = URL.createObjectURL.bind(URL);
  const nativeRevokeUrl = URL.revokeObjectURL.bind(URL);

  function stateMessage() {
    return {
      ...getState(),
      channel: channelFromUrl(location.href),
      hasSession: hasSessionHeaders(headers),
    };
  }

  function broadcastState(): void {
    const message = stateMessage();
    for (const { port, dispose } of workers.values()) {
      try {
        port.postMessage(message);
      } catch {
        dispose();
      }
    }
  }

  function schedulePatchedRevoke(url: string): void {
    const timer = window.setTimeout(() => {
      pendingRevokes.delete(url);
      nativeRevokeUrl(url);
    }, PATCHED_BLOB_TTL_MS);
    pendingRevokes.set(url, timer);
  }

  function flushPendingBlobs(): void {
    for (const [url, timer] of pendingRevokes) {
      window.clearTimeout(timer);
      nativeRevokeUrl(url);
    }
    pendingRevokes.clear();
    for (const timer of pendingSourceEvictions.values()) {
      window.clearTimeout(timer);
    }
    pendingSourceEvictions.clear();
    blobSources.clear();
  }

  // Twitch creates its player worker from a Blob and may revoke the URL immediately.
  // Keep a bounded map of JS blobs and defer revoking patched worker URLs so chained wrappers stay valid.
  URL.createObjectURL = (value) => {
    const url = nativeCreateUrl(value);
    if (value instanceof Blob && (!value.type || /javascript|ecmascript/i.test(value.type))) {
      const staleEviction = pendingSourceEvictions.get(url);
      if (staleEviction !== undefined) {
        window.clearTimeout(staleEviction);
        pendingSourceEvictions.delete(url);
      }
      setBounded(blobSources, url, value, 40);
    }
    return url;
  };

  URL.revokeObjectURL = (url) => {
    const key = String(url);
    if (blobSources.has(key) && !pendingSourceEvictions.has(key)) {
      const timer = window.setTimeout(() => {
        pendingSourceEvictions.delete(key);
        blobSources.delete(key);
      }, SOURCE_REVOKE_GRACE_MS);
      pendingSourceEvictions.set(key, timer);
    }
    nativeRevokeUrl(url);
  };

  function readBlobTextSync(url: string, fallbackBlob?: Blob): string | undefined {
    if (fallbackBlob && fallbackBlob.size > MAX_INSPECT_BLOB_BYTES) return undefined;

    const readDirect = (targetUrl: string): string | undefined => {
      try {
        const req = new XMLHttpRequest();
        xhr.nativeOpen.call(req, 'GET', targetUrl, false);
        xhr.nativeSend.call(req, null);
        if (
          req.status === 200 ||
          (req.status === 0 && typeof req.responseText === 'string' && req.responseText.length > 0)
        ) {
          return req.responseText;
        }
      } catch {
        // Unreadable or already-revoked blob URL.
      }
      return undefined;
    };

    const direct = readDirect(url);
    if (direct !== undefined) return direct;

    if (!fallbackBlob) return undefined;
    const tempUrl = nativeCreateUrl(fallbackBlob);
    try {
      return readDirect(tempUrl);
    } finally {
      nativeRevokeUrl(tempUrl);
    }
  }

  function attachBridge(worker: Worker): () => void {
    const { port1, port2 } = new MessageChannel();
    const channels = new Set<string>();
    const pending = new Set<AbortController>();
    function dispose() {
      workers.delete(worker);
      port1.close();
      for (const request of pending) request.abort();
      pending.clear();
    }
    // Only the injected script receives this port. Ordinary player messages cannot
    // trigger authenticated GraphQL requests or read our replies.
    port1.onmessage = ({ data, ports }: MessageEvent<unknown>) => {
      const reply = ports[0];
      const state = getState();
      const respond = (value?: unknown) => {
        reply?.postMessage(value);
        reply?.close();
      };
      if (!isRecord(data) || data.revision !== state.revision) return respond();
      if (!reply) {
        if (state.bypass) return;
        if (isActivity(data.activity)) onActivity(data.activity);
        else if (data.kind === 'csai') onAdBlocked(data.kind);
        return;
      }
      if (typeof data.key === 'string') return respond(catalog.get(data.key));
      if (isChannelName(data.channel)) {
        addBounded(channels, data.channel, 160);
        return respond(isBypassed(data.channel));
      }
      if (state.bypass || typeof data.anonymous !== 'boolean' || pending.size >= 32)
        return respond();
      const payload = playbackPayload(data.body);
      if (!payload) return respond();

      const request = new AbortController();
      pending.add(request);
      const timer = window.setTimeout(() => request.abort(), 2800);
      reply.onmessage = (event) => {
        if (event.data === 'cancel') request.abort();
      };
      void postGql(nativeFetch, payload, headers, {
        anonymous: data.anonymous,
        signal: request.signal,
      })
        .then((result) => {
          if (request.signal.aborted || result === undefined) return respond();
          respond({ status: 200, body: JSON.stringify(result) });
        })
        .catch(() => respond())
        .finally(() => {
          pending.delete(request);
          window.clearTimeout(timer);
        });
    };
    port1.postMessage(stateMessage());
    worker.postMessage({ twitchAdblockerInit: true }, [port2]);
    workers.set(worker, { dispose, channels, port: port1 });
    return dispose;
  }

  window.Worker = new Proxy(window.Worker, {
    construct(WorkerCtor, args, target) {
      const rawUrl = args[0] !== undefined ? String(args[0]) : '';
      const options = args[1] as WorkerOptions | undefined;
      if (!rawUrl || options?.type === 'module') {
        return Reflect.construct(WorkerCtor, args, target);
      }

      const capturedBlob = rawUrl.startsWith('blob:') ? blobSources.get(rawUrl) : undefined;
      let sourceText: string | undefined;
      let nestedSourceText: string | undefined;

      if (rawUrl.startsWith('blob:')) {
        sourceText = readBlobTextSync(rawUrl, capturedBlob);
        if (sourceText === undefined) {
          return Reflect.construct(WorkerCtor, args, target);
        }

        const nestedBlobUrl = extractImportedUrls(sourceText).find((imported) =>
          imported.startsWith('blob:'),
        );
        if (nestedBlobUrl) {
          nestedSourceText = readBlobTextSync(nestedBlobUrl, blobSources.get(nestedBlobUrl));
        }
      }

      const decision = classifyWorkerTarget(
        rawUrl,
        options,
        sourceText,
        location.href,
        nestedSourceText,
      );

      if (decision.action === 'ignore') {
        return Reflect.construct(WorkerCtor, args, target);
      }

      const patchedBlob =
        decision.action === 'patch-blob'
          ? new Blob([workerSource, '\n', capturedBlob ?? decision.sourceText], {
              type: 'text/javascript',
            })
          : new Blob(
              [workerSource, '\nimportScripts(', JSON.stringify(decision.scriptUrl), ');\n'],
              { type: 'text/javascript' },
            );
      const patchedUrl = nativeCreateUrl(patchedBlob);

      try {
        const worker: Worker = Reflect.construct(
          WorkerCtor,
          [patchedUrl, ...args.slice(1)],
          target,
        );
        schedulePatchedRevoke(patchedUrl);
        const dispose = attachBridge(worker);

        const nativeTerminate = worker.terminate.bind(worker);
        worker.terminate = () => {
          dispose();
          nativeTerminate();
        };

        return worker;
      } catch {
        nativeRevokeUrl(patchedUrl);
        return Reflect.construct(WorkerCtor, args, target);
      }
    },
  });

  return {
    broadcastState,
    updatePolicy(channel, allowed) {
      const { revision } = getState();
      for (const { channels, port } of workers.values()) {
        if (channels.has(channel)) port.postMessage({ channel, allowed, revision });
      }
    },
    dispose() {
      flushPendingBlobs();
      for (const { dispose } of workers.values()) dispose();
    },
  };
}
