import { isHermesHost, parseCommercialEvent } from '../../../api/Twitch/hermes.ts';
import type { Activity } from '../../../shared/types.ts';

interface HermesObserverOptions {
  getChannel: () => string | undefined;
  shouldTrack: (channel: string) => boolean;
  onActivity: (activity: Activity) => void;
}

export interface HermesObserver {
  clear: (emitIdle?: boolean) => void;
  clearIfChannel: (channel: string, emitIdle?: boolean) => void;
  syncRoute: () => void;
}

export function installHermesObserver({
  getChannel,
  shouldTrack,
  onActivity,
}: HermesObserverOptions): HermesObserver {
  let active: { channel: string; heartbeat: number; endTimer: number } | undefined;

  function clear(emitIdle = false): void {
    if (!active) return;
    const { channel, heartbeat, endTimer } = active;
    window.clearInterval(heartbeat);
    window.clearTimeout(endTimer);
    active = undefined;
    if (emitIdle) onActivity({ id: channel, state: 'idle' });
  }

  function start(channel: string, durationSec: number): void {
    clear(false);
    const endsAt = performance.now() + durationSec * 1_000;
    const pulse = () => {
      if (getChannel() !== channel || !shouldTrack(channel)) {
        clear(true);
        return;
      }
      onActivity({
        id: channel,
        state: 'blocking',
        source: 'embed',
        quality: 'HD',
        remainingSec: Math.max(0, (endsAt - performance.now()) / 1_000),
      });
    };
    pulse();
    const heartbeat = window.setInterval(pulse, 8_000);
    const endTimer = window.setTimeout(() => clear(true), durationSec * 1_000);
    active = { channel, heartbeat, endTimer };
  }

  // Passively observe Twitch Hermes commercial notifications so ad breaks prevented
  // upfront by the embed token rewrite still surface in the badge and player notice.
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

  return {
    clear,
    clearIfChannel(channel: string, emitIdle = true) {
      if (active?.channel === channel) clear(emitIdle);
    },
    syncRoute() {
      if (active && getChannel() !== active.channel) clear(true);
    },
  };
}
