import { api } from '../shared/api.ts';
import { formatBadgeCount } from '../shared/format.ts';
import type { ProtectionState } from '../shared/types.ts';

const BADGE_COLOR = '#101c3f';
const BADGE_TEXT_COLOR = '#ffffff';

let colors: Promise<unknown> | undefined;

// The colors never change, so they are set once for all tabs instead of with every count.
function setBadgeColors(): void {
  colors ??= Promise.all([
    api.action.setBadgeBackgroundColor({ color: BADGE_COLOR }),
    api.action.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR }),
  ]).catch(() => {
    colors = undefined;
  });
}

export async function updateTabBadge(
  tabId: number,
  blocked: number,
  state: ProtectionState = 'ready',
): Promise<void> {
  if (!api.action) return;
  const shouldHide = (state !== 'ready' && state !== 'blocking') || blocked <= 0;
  const text = shouldHide ? '' : formatBadgeCount(blocked);
  try {
    // Waiting for the colors would let a newer clear overtake this count.
    if (text) setBadgeColors();
    await api.action.setBadgeText({ tabId, text });
  } catch {
    // Tab may have closed while updating the toolbar badge.
  }
}
