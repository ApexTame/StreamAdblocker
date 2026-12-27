import { isHermesHost, parseCommercialEvent } from '../../../api/Twitch/hermes.ts';
import type { Activity } from '../../../shared/types.ts';

interface HermesObserverOptions {
  getChannel: () => string | undefined;
  shouldTrack: (channel: string) => boolean;
  onActivity: (activity: Activity) => void;
}

export function installHermesObserver({
  getChannel,
  shouldTrack,
  onActivity,
}: HermesObserverOptions): () => number {
  let active:
    | {
        channel: string;
        durationSec: number;
        startedAt: number;
        endsAt: number;
        creditedSec: number;
        heartbeat: number;
        endTimer: number;
      }
    | undefined;

  function clear(emitIdle = false, creditElapsed = false): number {
    if (!active) return 0;
    const { channel, durationSec, startedAt, creditedSec, heartbeat, endTimer } = active;
    window.clearInterval(heartbeat);
    window.clearTimeout(endTimer);
    active = undefined;
    if (emitIdle) {
      const elapsed = creditElapsed
        ? Math.min(durationSec, Math.max(0, (performance.now() - startedAt) / 1_000))
        : creditedSec;
      const savedSec = Math.max(0, elapsed - creditedSec);
      onActivity({
        id: channel,
        state: 'idle',
        ...(savedSec > 0 ? { savedSec } : {}),
      });
      return creditedSec + savedSec;
    }
    return creditedSec;
  }

  function start(channel: string, durationSec: number): void {
    const startedAt = performance.now();
    // Ignore duplicate commercial deliveries while a break is already active on this channel.
    if (active && active.channel === channel && startedAt < active.endsAt) return;
    clear();
    const endsAt = startedAt + durationSec * 1_000;
    const pulse = (credit: boolean) => {
      if (getChannel() !== channel || !shouldTrack(channel)) {
        clear(true, credit);
        return;
      }
      const now = performance.now();
      let savedSec = 0;
      if (credit && active) {
        const elapsed = Math.min(durationSec, Math.max(0, (now - startedAt) / 1_000));
        savedSec = Math.max(0, elapsed - active.creditedSec);
        if (savedSec > 0) active.creditedSec = elapsed;
      }
      onActivity({
        id: channel,
        state: 'blocking',
        source: 'embed',
        adType: 'commercial',
        quality: 'HD',
        remainingSec: Math.max(0, (endsAt - now) / 1_000),
        ...(savedSec > 0 ? { savedSec } : {}),
      });
    };
    const heartbeat = window.setInterval(() => pulse(true), 8_000);
    const endTimer = window.setTimeout(() => clear(true, true), durationSec * 1_000);
    active = { channel, durationSec, startedAt, endsAt, creditedSec: 0, heartbeat, endTimer };
    pulse(false);
  }

  // Passively observe Twitch Hermes commercial notifications so ad breaks prevented
  // upfront by the embed token rewrite still surface in the badge and player notification.
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(WebSocketCtor, args, target) {
      const ws: WebSocket = Reflect.construct(WebSocketCtor, args, target);
      if (isHermesHost(String(args[0]))) {
        ws.addEventListener('message', (event) => {
          const commercial = parseCommercialEvent(event.data);
          if (!commercial) return;
          const channel = getChannel();
          if (!channel || !shouldTrack(channel)) return;
          start(channel, commercial.durationSec);
        });
      }
      return ws;
    },
  });

  return clear;
}
