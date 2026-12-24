// Protobuf field 15 set to 1 inside the player request's base64 `params`. YouTube then returns
// the same video without ads. Stripping ads from a normal response instead makes its video
// server withhold playback for about as long as the ads would have run.
const NO_ADS_FIELD = '\x78\x01';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Hover previews open with fields 12 and 25. They never have ads and must stay muted.
const PREVIEW_FIELDS = '\x60\x01\xc8\x01\x01';

function addNoAdsField(params: unknown): unknown {
  if (params !== undefined && typeof params !== 'string') return params;
  try {
    const decoded = atob(
      decodeURIComponent(params ?? '')
        .replaceAll('-', '+')
        .replaceAll('_', '/'),
    );
    if (decoded.startsWith(PREVIEW_FIELDS)) return params;
    return btoa(decoded + NO_ADS_FIELD)
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
  } catch {
    return params;
  }
}

export function readRequestedVideoId(body: unknown): string | undefined {
  const root = asRecord(body);
  if (!root || !('context' in root)) return undefined;
  const request = 'playbackContext' in root ? root : asRecord(root.playerRequest);
  if (!request || !('playbackContext' in request)) return undefined;
  return typeof request.videoId === 'string' ? request.videoId : undefined;
}

// Returns a tagged copy of /youtubei/v1/player bodies and of the player request nested in
// get_watch bodies. Anything else is returned as is.
export function withNoAdsRequest(body: unknown): unknown {
  const root = asRecord(body);
  if (!root || !('context' in root)) return body;
  if ('playbackContext' in root) {
    const params = addNoAdsField(root.params);
    return params === root.params ? body : { ...root, params };
  }

  const nested = asRecord(root.playerRequest);
  if (!nested || !('playbackContext' in nested)) return body;
  const params = addNoAdsField(nested.params);
  return params === nested.params ? body : { ...root, playerRequest: { ...nested, params } };
}
