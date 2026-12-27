import { TWITCH_BASE_URL } from '../channel.ts';

export const WORKER_SENTINEL = 'streamAdblocker.twitchWorker.v1';
export const PAGE_SENTINEL = 'streamAdblocker.twitchPage.v1';

const TWITCH_WORKER_HOST = /(?:^|\.)(?:twitchcdn\.net|twitch\.tv|ttvnw\.net|live-video\.net)$/i;
const TWITCH_WORKER_PATH =
  /(?:amazon[-_.]?ivs|wasm[-_.]?worker|ivs[-_.]?worker|player[-_.]?worker|media[-_.]?worker|hls[-_.]?worker)/i;
const IMPORT_SCRIPTS_URL = /importScripts\s*\(([^)]+)\)/gi;
const STRING_LITERAL = /['"`]([^'"`\s]+)['"`]/g;
const URL_LITERAL = /['"`](?:[a-z][\w+.-]*:|\.{0,2}\/)[^'"`]*['"`]/gi;
const INLINE_PLAYER_SIGNAL = /(?:amazon[-_.]?ivs|wasmworker|usher\.ttvnw\.net|EXT-X-STREAM-INF)/i;

export type WorkerTargetDecision =
  | { action: 'ignore' }
  | { action: 'patch-blob'; sourceText: string }
  | { action: 'patch-url'; scriptUrl: string };

export function isTwitchPlayerWorkerUrl(rawUrl: string, baseUrl = TWITCH_BASE_URL): boolean {
  if (!rawUrl || !URL.canParse(rawUrl, baseUrl)) return false;
  const parsed = new URL(rawUrl, baseUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return TWITCH_WORKER_HOST.test(parsed.hostname) && TWITCH_WORKER_PATH.test(parsed.pathname);
}

export function extractImportedUrls(source: string): string[] {
  const urls: string[] = [];
  for (const [, args] of source.matchAll(IMPORT_SCRIPTS_URL)) {
    for (const [, url] of args!.matchAll(STRING_LITERAL)) {
      if (url) urls.push(url);
    }
  }
  return urls;
}

export function isTwitchPlayerWorkerSource(source: string, baseUrl = TWITCH_BASE_URL): boolean {
  if (!source) return false;
  for (const imported of extractImportedUrls(source)) {
    if (isTwitchPlayerWorkerUrl(imported, baseUrl)) return true;
  }
  // A rejected script URL can itself contain IVS keywords.
  return INLINE_PLAYER_SIGNAL.test(source.replace(IMPORT_SCRIPTS_URL, '').replace(URL_LITERAL, ''));
}

export function classifyWorkerTarget(
  rawUrl: string,
  options?: WorkerOptions,
  sourceText?: string,
  baseUrl = TWITCH_BASE_URL,
  nestedSourceText?: string,
): WorkerTargetDecision {
  // Twitch's Amazon IVS player worker is always a classic script; skip module workers (e.g. extensions).
  if (options?.type === 'module') return { action: 'ignore' };
  if (!rawUrl) return { action: 'ignore' };

  if (rawUrl.startsWith('blob:')) {
    if (
      !sourceText ||
      sourceText.includes(WORKER_SENTINEL) ||
      nestedSourceText?.includes(WORKER_SENTINEL)
    ) {
      return { action: 'ignore' };
    }

    const isPlayer =
      isTwitchPlayerWorkerSource(sourceText, baseUrl) ||
      Boolean(nestedSourceText && isTwitchPlayerWorkerSource(nestedSourceText, baseUrl));
    if (!isPlayer) return { action: 'ignore' };

    return { action: 'patch-blob', sourceText };
  }

  if (isTwitchPlayerWorkerUrl(rawUrl, baseUrl)) {
    return { action: 'patch-url', scriptUrl: new URL(rawUrl, baseUrl).href };
  }

  return { action: 'ignore' };
}
