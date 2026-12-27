import { formatStatCount } from './format.ts';
import { NOTIFICATION_ATTR } from './playerNotification.ts';
import { watchTheme } from './theme.ts';

declare const CARD_HTML: string;
declare const CARD_CSS: string;

const SHOW_MS = 4_000;
const LEAVE_MS = 400;

function mountCard(site: string) {
  const host = document.createElement('div');
  host.setAttribute(NOTIFICATION_ATTR, 'blocked');
  const shadow = host.attachShadow({ mode: 'open' });
  // Only the local, build-time styles and React template are inserted here.
  shadow.innerHTML = `<style>${CARD_CSS}</style>${CARD_HTML}`;
  const count = shadow.querySelector('strong');
  const detail = shadow.querySelector('strong + span');
  if (detail) detail.textContent = `on ${site}`;
  const stopTheme = watchTheme(host, () => {});
  document.body.append(host);

  return {
    setCount(blocked: number) {
      const label = blocked === 1 ? 'ad blocked' : 'ads blocked';
      if (count) count.textContent = `${formatStatCount(blocked)} ${label}`;
    },
    setLeaving(leaving: boolean) {
      host.toggleAttribute('data-leaving', leaving);
    },
    remove() {
      stopTheme();
      host.remove();
    },
  };
}

/**
 * Shows for a moment how many ads the page had. It runs in the extension's own world, because
 * pages can forbid their scripts to insert HTML, as YouTube does.
 */
export function createCardNotification(): {
  setEnabled: (value: boolean) => void;
  update: (blocked: number, delta: number) => void;
} {
  let enabled = false;
  let blocked = 0;
  let due = false;
  let card: ReturnType<typeof mountCard> | undefined;
  let timer: number | undefined;

  function remove() {
    window.clearTimeout(timer);
    card?.remove();
    card = undefined;
  }

  function hide() {
    if (!card) return;
    card.setLeaving(true);
    window.clearTimeout(timer);
    timer = window.setTimeout(remove, LEAVE_MS);
  }

  function clear() {
    due = false;
    hide();
  }

  // Ads can be blocked before the settings or the page are there, or while nobody looks at the
  // tab, and then the card waits.
  function show() {
    if (!enabled || !due || document.hidden || !document.body) return;
    card ??= mountCard(location.hostname.replace(/^www\./, ''));
    // Another ad brings a card that is on its way out back in.
    card.setLeaving(false);
    card.setCount(blocked);
    window.clearTimeout(timer);
    timer = window.setTimeout(clear, SHOW_MS);
  }

  if (window === window.top) {
    document.addEventListener('DOMContentLoaded', show, { once: true });
    document.addEventListener('visibilitychange', show);
    window.addEventListener('pagehide', () => {
      due = false;
      remove();
    });
  }

  return {
    setEnabled(value) {
      const next = value && window === window.top;
      if (enabled === next) return;
      enabled = next;
      if (enabled) show();
      else hide();
    },
    update(total, delta) {
      blocked = total;
      if (total === 0) clear();
      else if (delta > 0) {
        due = true;
        show();
      }
    },
  };
}
