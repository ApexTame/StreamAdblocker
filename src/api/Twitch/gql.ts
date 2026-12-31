import { TWITCH_BASE_URL } from '../../platforms/Twitch/channel.ts';
import { isRecord } from '../../shared/record.ts';

export const GQL_URL = 'https://gql.twitch.tv/gql';
const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

const PAT_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';

const PAT_QUERY = `
  query PlaybackAccessToken_Template(
    $login: String!
    $isLive: Boolean!
    $vodID: ID!
    $isVod: Boolean!
    $playerType: String!
    $platform: String!
  ) {
    streamPlaybackAccessToken(
      channelName: $login
      params: { platform: $platform, playerBackend: "mediaplayer", playerType: $playerType }
    ) @include(if: $isLive) {
      value
      signature
      __typename
    }
    videoPlaybackAccessToken(
      id: $vodID
      params: { platform: $platform, playerBackend: "mediaplayer", playerType: $playerType }
    ) @include(if: $isVod) {
      value
      signature
      __typename
    }
  }
`
  .replace(/\s+/g, ' ')
  .trim();

export interface AccessToken {
  token: string;
  signature: string;
}

export type GqlHeaders = Record<string, string>;

export type GqlTransport = (
  body: string,
  anonymous: boolean,
  signal?: AbortSignal | null,
) => Promise<unknown>;

interface GqlCallOptions {
  anonymous?: boolean | undefined;
  transport?: GqlTransport | undefined;
  signal?: AbortSignal | null | undefined;
}

const CAPTURED_HEADERS = [
  'Client-Integrity',
  'X-Device-Id',
  'Authorization',
  'Client-Version',
  'Client-Session-Id',
] as const;

const DEVICE_ID_HEADERS = ['X-Device-Id', 'Device-ID', 'Client-Session-Id'] as const;
export const VOD_PATH = /^\/(?:videos\/\d+|[^/]+\/v\/\d+)/i;

function requestHeaders(input: RequestInfo | URL, init?: RequestInit): HeadersInit | undefined {
  return init?.headers ?? (input instanceof Request ? input.headers : undefined);
}

function randomCacheBuster(): string {
  return String(Math.floor(Math.random() * 1e7));
}

export type AdHost = 'twitch' | 'amazon';

export function adHost(raw: string): AdHost | undefined {
  if (/^https:\/\/[\w.-]+\.net\//i.test(raw) || /^\/[\w.-]/.test(raw)) return;
  // Both ad domains contain "ads". Leave credentials, escapes and non-ASCII hosts to URL.
  if (/^https:\/\/(?![\w.-]*ads)[\w.-]+\//i.test(raw)) return;
  if (!URL.canParse(raw, TWITCH_BASE_URL)) return;

  const host = new URL(raw, TWITCH_BASE_URL).hostname.toLowerCase();
  if (host === 'edge.ads.twitch.tv' || host.endsWith('.edge.ads.twitch.tv')) return 'twitch';
  if (host === 'amazon-adsystem.com' || host.endsWith('.amazon-adsystem.com')) return 'amazon';
}

export function isCsaiOrVodAd(host: AdHost | undefined, getPathname: () => string): boolean {
  return host === 'twitch' || (host === 'amazon' && VOD_PATH.test(getPathname()));
}

export function extractGqlHeaders(input: RequestInfo | URL, init?: RequestInit): GqlHeaders {
  const source = requestHeaders(input, init);
  if (!source) return {};
  const headers = source instanceof Headers ? source : new Headers(source);
  const found: GqlHeaders = {};

  for (const name of CAPTURED_HEADERS) {
    const value = headers.get(name) || (name === 'X-Device-Id' && headers.get('Device-ID'));
    if (value) found[name] = value;
  }

  return found;
}

export function headersWithoutDeviceId(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers(requestHeaders(input, init));

  for (const name of DEVICE_ID_HEADERS) {
    headers.delete(name);
  }

  return headers;
}

function rewriteTokenOperation(
  op: unknown,
  isWhitelisted: (channel: string) => boolean,
): string | undefined {
  if (!op || typeof op !== 'object') return;

  const entry = op as { operationName?: unknown; variables?: Record<string, unknown> };
  const operationName = String(entry.operationName ?? '');
  const vars = entry.variables;

  if (!operationName.startsWith('PlaybackAccessToken') || !vars) return;
  if (vars.isLive !== true || vars.isVod === true) return;

  const login = typeof vars.login === 'string' ? vars.login.toLowerCase() : '';
  if (!login || isWhitelisted(login)) return;

  const playerType = typeof vars.playerType === 'string' ? vars.playerType : '';
  if (!playerType || playerType === 'picture-by-picture') return;

  if (playerType !== 'embed') {
    vars.playerType = 'embed';
  }

  return login;
}

// Rewrites the page's live PlaybackAccessToken GQL call to playerType="embed" without
// device-id headers (preserving Authorization when logged in) to prevent pre-rolls.
export function rewritePageTokenRequest(
  body: string,
  isWhitelisted: (channel: string) => boolean,
): { body: string; channels: string[] } | undefined {
  if (!body.includes('PlaybackAccessToken')) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }

  const operations = Array.isArray(parsed) ? parsed : [parsed];
  const channels: string[] = [];

  for (const op of operations) {
    const channel = rewriteTokenOperation(op, isWhitelisted);
    if (channel) channels.push(channel);
  }

  if (!channels.length) return;
  return { body: JSON.stringify(parsed), channels };
}

export function buildUsherUrl(channel: string, access: AccessToken, original?: string): string {
  const encodedChannel = encodeURIComponent(channel);
  const replacements: Record<string, string> = {
    fast_bread: 'true',
    token: encodeURIComponent(access.token),
    sig: encodeURIComponent(access.signature),
    p: randomCacheBuster(),
    play_session_id: crypto.randomUUID().replaceAll('-', ''),
  };

  if (original && URL.canParse(original)) {
    const parsed = new URL(original);
    const basePath = parsed.pathname.startsWith('/api/v2/')
      ? '/api/v2/channel/hls/'
      : '/api/channel/hls/';

    const seen = new Set<string>();
    const params: string[] = [];

    for (const pair of parsed.search.slice(1).split('&')) {
      if (!pair) continue;

      const eq = pair.indexOf('=');
      const key = decodeURIComponent(eq >= 0 ? pair.slice(0, eq) : pair);
      if (key === 'parent_domains') continue;

      if (Object.hasOwn(replacements, key)) {
        if (seen.has(key)) continue;
        seen.add(key);
        params.push(`${key}=${replacements[key]}`);
      } else {
        params.push(pair);
      }
    }

    for (const [key, value] of Object.entries(replacements)) {
      if (!seen.has(key)) {
        params.push(`${key}=${value}`);
      }
    }

    return `https://usher.ttvnw.net${basePath}${encodedChannel}.m3u8?${params.join('&')}`;
  }

  const fallbackParams = [
    'allow_source=true',
    `fast_bread=${replacements.fast_bread}`,
    `p=${replacements.p}`,
    `play_session_id=${replacements.play_session_id}`,
    'player_backend=mediaplayer',
    'playlist_include_framerate=true',
    'reassignments_supported=false',
    `sig=${replacements.sig}`,
    'supported_codecs=avc1',
    `token=${replacements.token}`,
  ];

  return `https://usher.ttvnw.net/api/channel/hls/${encodedChannel}.m3u8?${fallbackParams.join('&')}`;
}

export function buildVodUsherUrl(vodId: string, access: AccessToken, original?: string): string {
  let codecs = 'avc1';

  if (original && URL.canParse(original)) {
    codecs = new URL(original).searchParams.get('supported_codecs') || codecs;
  }

  const params = [
    'allow_source=true',
    'allow_audio_only=true',
    `p=${randomCacheBuster()}`,
    'platform=web',
    'player_backend=mediaplayer',
    'playlist_include_framerate=true',
    `supported_codecs=${encodeURIComponent(codecs)}`,
    `sig=${encodeURIComponent(access.signature)}`,
    `token=${encodeURIComponent(access.token)}`,
  ];

  return `https://usher.ttvnw.net/vod/${encodeURIComponent(vodId)}.m3u8?${params.join('&')}`;
}

export function hasSessionHeaders(headers: GqlHeaders): boolean {
  return Boolean(headers.Authorization || DEVICE_ID_HEADERS.some((name) => headers[name]));
}

function buildGqlHeaders(captured: GqlHeaders, anonymous?: boolean): GqlHeaders {
  const headers: GqlHeaders = {
    'Client-ID': CLIENT_ID,
    'Content-Type': 'text/plain; charset=UTF-8',
  };

  for (const [key, value] of Object.entries(captured)) {
    if (!value) continue;

    const lower = key.toLowerCase();
    if (
      anonymous &&
      (lower === 'authorization' ||
        lower.includes('device-id') ||
        lower === 'client-session-id' ||
        lower === 'client-integrity')
    ) {
      continue;
    }

    headers[key] = value;
  }

  return headers;
}

export async function postGql(
  request: typeof fetch,
  payload: object,
  captured: GqlHeaders,
  options: GqlCallOptions,
): Promise<unknown> {
  const body = JSON.stringify(payload);

  if (options.transport) {
    const relayed = await options.transport(body, !!options.anonymous, options.signal);
    if (!isRecord(relayed) || relayed.status !== 200 || typeof relayed.body !== 'string') return;

    try {
      return JSON.parse(relayed.body);
    } catch {
      return;
    }
  }

  const response = await request(GQL_URL, {
    method: 'POST',
    headers: buildGqlHeaders(captured, options.anonymous),
    body,
    credentials: 'omit',
    cache: 'no-store',
    signal: options.signal ?? null,
  });

  // Only a rate limit or an outage is certain to refuse any query. Another error can mean that
  // Twitch no longer accepts this one, so it counts as an answer without data.
  if (response.status === 429 || response.status > 501) return null;
  if (!response.ok) return {};
  return response.json().catch(() => undefined);
}

function readToken(answer: unknown): AccessToken | undefined {
  if (!answer || typeof answer !== 'object') return;

  const root = answer as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<
    string,
    unknown
  >;

  const access = (data.streamPlaybackAccessToken ?? data.videoPlaybackAccessToken) as
    { value?: unknown; signature?: unknown } | undefined;

  if (typeof access?.value === 'string' && typeof access?.signature === 'string') {
    return { token: access.value, signature: access.signature };
  }
}

// Null means that Twitch refused the token, undefined that no answer arrived.
async function fetchPlaybackToken(
  request: typeof fetch,
  variables: Record<string, string | boolean>,
  captured: GqlHeaders,
  options: GqlCallOptions,
): Promise<AccessToken | null | undefined> {
  const persistedPayload = {
    operationName: 'PlaybackAccessToken',
    variables,
    extensions: { persistedQuery: { version: 1, sha256Hash: PAT_HASH } },
  };

  const stored = await postGql(request, persistedPayload, captured, options);
  if (stored === null) return null;
  const persisted = readToken(stored);
  if (persisted || options.signal?.aborted) return persisted;

  const templatePayload = {
    operationName: 'PlaybackAccessToken_Template',
    query: PAT_QUERY,
    variables,
  };

  const answer = await postGql(request, templatePayload, captured, options);
  return answer === undefined ? undefined : (readToken(answer) ?? null);
}

export async function fetchAccessToken(
  request: typeof fetch,
  channel: string,
  params: { playerType: string; platform: string; anonymous?: boolean },
  captured: GqlHeaders,
  options: GqlCallOptions = {},
): Promise<AccessToken | null | undefined> {
  return fetchPlaybackToken(
    request,
    {
      isLive: true,
      login: channel,
      isVod: false,
      vodID: '',
      playerType: params.playerType,
      platform: params.platform,
    },
    captured,
    { ...options, anonymous: params.anonymous },
  );
}

export async function fetchVodAccessToken(
  request: typeof fetch,
  vodId: string,
  captured: GqlHeaders,
  options: GqlCallOptions = {},
): Promise<AccessToken | null | undefined> {
  return fetchPlaybackToken(
    request,
    {
      isLive: false,
      login: '',
      isVod: true,
      vodID: vodId,
      playerType: 'site',
      platform: 'web',
    },
    captured,
    options,
  );
}

interface ArchiveLookupResponse {
  errors?: unknown;
  data?: {
    user?: {
      stream?: {
        archiveVideo?: { id?: string; status?: string } | null;
      } | null;
      videos?: {
        edges?: Array<{ node?: { id?: string; status?: string } }>;
      };
    };
  };
}

export async function fetchLiveArchiveId(
  request: typeof fetch,
  channel: string,
  captured: GqlHeaders,
  options: GqlCallOptions = {},
): Promise<string | null | undefined> {
  const query = `
    query {
      user(login: ${JSON.stringify(channel)}) {
        stream { archiveVideo { id status } }
        videos(first: 1, type: ARCHIVE, sort: TIME) {
          edges { node { id status } }
        }
      }
    }
  `
    .replace(/\s+/g, ' ')
    .trim();

  const answer = (await postGql(request, { query }, captured, options)) as ArchiveLookupResponse;
  const streamArchive = answer?.data?.user?.stream?.archiveVideo;
  if (streamArchive?.status === 'RECORDING' && streamArchive.id) {
    return String(streamArchive.id);
  }

  const edges = answer?.data?.user?.videos?.edges;
  const node = edges?.[0]?.node;
  if (node?.status === 'RECORDING' && node.id) {
    return String(node.id);
  }

  // Only an explicit negative result should suppress further archive lookups.
  const notRecording = (status: unknown) =>
    typeof status === 'string' && status.length > 0 && status !== 'RECORDING';
  if (
    !options.signal?.aborted &&
    !answer?.errors &&
    Array.isArray(edges) &&
    (!edges.length || notRecording(node?.status)) &&
    (!streamArchive || notRecording(streamArchive.status))
  ) {
    return null;
  }
}
