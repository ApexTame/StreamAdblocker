const MAX_DURATION_SEC = 300;

interface CommercialEvent {
  durationSec: number;
  subscriptionId?: string | undefined;
}

function readDurationSec(payload: Record<string, unknown>): number | undefined {
  const raw = payload.length ?? payload.duration ?? payload.duration_seconds;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return;
  const rounded = Math.round(raw);
  if (rounded <= 0) return;
  return Math.min(MAX_DURATION_SEC, rounded);
}

function isCommercialType(value: unknown): boolean {
  return value === 'commercial' || value === 'commercial_break' || value === 'ad_break_begin';
}

export function isHermesHost(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const host = new URL(rawUrl).hostname.toLowerCase();
  return host === 'hermes.twitch.tv' || host === 'pubsub-edge.twitch.tv';
}

// Parses Twitch Hermes/PubSub WebSocket commercial notifications so the UI can
// reflect ad breaks prevented upfront by the embed token rewrite.
export function parseCommercialEvent(raw: unknown): CommercialEvent | undefined {
  if (typeof raw !== 'string') return;
  if (!raw.includes('commercial') && !raw.includes('ad_break')) return;

  let outer: unknown;
  try {
    outer = JSON.parse(raw);
  } catch {
    return;
  }

  if (!outer || typeof outer !== 'object') return;
  const root = outer as Record<string, unknown>;

  if (isCommercialType(root.type)) {
    const durationSec = readDurationSec(root);
    return durationSec ? { durationSec } : undefined;
  }

  if (root.type !== 'notification' || !root.notification || typeof root.notification !== 'object') {
    return;
  }

  const notification = root.notification as Record<string, unknown>;
  const pubsub = notification.pubsub;
  let inner: unknown = pubsub;

  if (typeof pubsub === 'string') {
    try {
      inner = JSON.parse(pubsub);
    } catch {
      return;
    }
  }

  if (!inner || typeof inner !== 'object') return;
  const payload = inner as Record<string, unknown>;
  if (!isCommercialType(payload.type)) return;

  const durationSec = readDurationSec(payload);
  if (!durationSec) return;

  const sub = notification.subscription as { id?: unknown } | undefined;
  const subscriptionId = typeof sub?.id === 'string' ? sub.id : undefined;

  return { durationSec, subscriptionId };
}
