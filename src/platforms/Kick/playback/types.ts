import type { VerifiedLiveMaster } from '../../../api/Kick/liveSource.ts';

export const KICK_AD_DOMAINS: readonly string[] = [
  '2mdn.net',
  'adservice.google.com',
  'doubleclick.net',
  'googleadservices.com',
  'googlesyndication.com',
  'googletagservices.com',
  'imasdk.googleapis.com',
  'useinsider.com',
];

export type KickAdKind = 'live' | 'vod' | 'endStream' | 'banners';

export type KickPolicy = Record<KickAdKind, boolean>;

export interface KickPreferences extends KickPolicy {
  indicator: boolean;
  whitelist: string[];
}

export interface BlockedAdSegment {
  id: string;
  duration: number;
  offset?: number;
  preroll?: boolean;
}

export const KICK_WORKER_PROTOCOL = '__ta_kick_worker__';

export interface KickWorkerSettings {
  blockLiveAds: boolean;
  blockVodAds: boolean;
  channel: string;
  verifiedMaster?: VerifiedLiveMaster;
}

export interface KickWorkerReport {
  name: string;
  kind: 'live' | 'vod';
  channel: string;
  segments: BlockedAdSegment[];
  preroll?: boolean;
}

const DISABLED_KICK_POLICY: KickPolicy = {
  live: false,
  vod: false,
  endStream: false,
  banners: false,
};

export const DISABLED_KICK_PREFERENCES: KickPreferences = {
  ...DISABLED_KICK_POLICY,
  indicator: false,
  whitelist: [],
};

export function resolveKickPolicy(preferences: KickPreferences, channel: string): KickPolicy {
  return preferences.whitelist.includes(channel.toLowerCase()) ? DISABLED_KICK_POLICY : preferences;
}

export function hasKickBlockingEnabled(policy: KickPolicy): boolean {
  return policy.live || policy.vod || policy.endStream || policy.banners;
}

export function replaceResponseBody(
  response: Response,
  body: string,
  contentType: string,
): Response {
  const headers = new Headers(response.headers);
  for (const name of ['content-length', 'content-encoding', 'etag', 'content-md5']) {
    headers.delete(name);
  }
  headers.set('content-type', contentType);
  // Capturing the original Response in clone() also retains its unread playlist body.
  const { url, redirected, type } = response;
  const preserveMetadata = (replacement: Response): Response => {
    const clone = replacement.clone.bind(replacement);
    Object.defineProperties(replacement, {
      url: { value: url },
      redirected: { value: redirected },
      type: { value: type },
      clone: { value: (): Response => preserveMetadata(clone()) },
    });
    return replacement;
  };
  return preserveMetadata(
    new Response(body, { status: response.status, statusText: response.statusText, headers }),
  );
}
