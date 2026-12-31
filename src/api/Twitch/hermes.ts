import { isRecord } from '../../shared/record.ts';

const MAX_DURATION_SEC = 300;

function isCommercialType(value: unknown): boolean {
  return value === 'commercial' || value === 'commercial_break' || value === 'ad_break_begin';
}

export function isHermesHost(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const host = new URL(rawUrl).hostname.toLowerCase();
  return host === 'hermes.twitch.tv' || host === 'pubsub-edge.twitch.tv';
}

export function parseCommercialEvent(raw: unknown): { durationSec: number } | undefined {
  if (typeof raw !== 'string') return;
  if (!raw.includes('commercial') && !raw.includes('ad_break')) return;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
    if (isRecord(payload) && payload.type === 'notification') {
      if (!isRecord(payload.notification)) return;
      const { pubsub } = payload.notification;
      payload = typeof pubsub === 'string' ? JSON.parse(pubsub) : pubsub;
    }
  } catch {
    return;
  }
  if (!isRecord(payload) || !isCommercialType(payload.type)) return;
  const length = payload.length ?? payload.duration ?? payload.duration_seconds;
  if (typeof length !== 'number' || !Number.isFinite(length)) return;
  const durationSec = Math.min(MAX_DURATION_SEC, Math.round(length));
  if (durationSec > 0) return { durationSec };
}
