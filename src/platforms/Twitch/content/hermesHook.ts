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
  let active: { channel: string; endsAt: number; stop: () => number } | undefined;

  function clear(): number {
    const credited = active?.stop() ?? 0;
    active = undefined;
    return credited;
  }

  function start(channel: string, durationSec: number): void {
    const startedAt = performance.now();
    // Ignore duplicate commercial deliveries while a break is already active on this channel.
    if (active?.channel === channel && startedAt < active.endsAt) return;
    clear();
    const endsAt = startedAt + durationSec * 1_000;
    let creditedSec = 0;
    const pulse = (now = performance.now(), ending = false) => {
      const elapsed = Math.min(durationSec, Math.max(0, (now - startedAt) / 1_000));
      const savedSec = Math.max(0, elapsed - creditedSec);
      creditedSec += savedSec;
      const credit = savedSec > 0 ? { savedSec } : {};
      if (ending || getChannel() !== channel || !shouldTrack(channel)) {
        clear();
        onActivity({ id: channel, state: 'idle', ...credit });
        return;
      }
      onActivity({
        id: channel,
        state: 'blocking',
        source: 'embed',
        // Twitch sends the notice only to people already watching, so for them it is a mid-roll.
        adType: 'midroll',
        quality: 'HD',
        remainingSec: Math.max(0, (endsAt - now) / 1_000),
        ...credit,
      });
    };
    const heartbeat = window.setInterval(pulse, 8_000);
    const endTimer = window.setTimeout(() => pulse(performance.now(), true), durationSec * 1_000);
    active = {
      channel,
      endsAt,
      stop() {
        window.clearInterval(heartbeat);
        window.clearTimeout(endTimer);
        return creditedSec;
      },
    };
    pulse(startedAt);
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
