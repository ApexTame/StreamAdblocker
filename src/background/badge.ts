import { api } from '../shared/api.ts';
import { formatBadgeCount } from '../shared/format.ts';
import type { ProtectionState } from '../shared/types.ts';

const BG_DARK = '#09090b';
const BG_BLOCKING = '#d42433';
const TEXT_LIGHT = '#f5f5f7';

export async function updateTabBadge(
  tabId: number,
  blocked: number,
  state: ProtectionState = 'ready',
): Promise<void> {
  if (!api.action) return;
  const shouldHide =
    state === 'off' || state === 'whitelisted' || state === 'subscribed' || blocked <= 0;
  const text = shouldHide ? '' : formatBadgeCount(blocked);
  try {
    await api.action.setBadgeText({ tabId, text });
    if (text) {
      await api.action.setBadgeBackgroundColor({
        tabId,
        color: state === 'blocking' ? BG_BLOCKING : BG_DARK,
      });
      if (typeof api.action.setBadgeTextColor === 'function') {
        await api.action.setBadgeTextColor({ tabId, color: TEXT_LIGHT });
      }
    }
  } catch {
    // Tab may have closed while updating the toolbar badge.
  }
}

export async function clearTabBadge(tabId: number): Promise<void> {
  await updateTabBadge(tabId, 0, 'ready');
}
