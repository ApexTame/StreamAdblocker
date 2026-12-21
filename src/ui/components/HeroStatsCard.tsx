import { formatChannelName, formatStatCount } from '../../shared/format.ts';
import { getPlatformInfo, PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import type { PlatformTotals } from '../../shared/settings.ts';
import { Icon } from '../elements/Icon.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';
import type { ActiveTab } from '../popup/usePopupState.ts';

interface HeroStatsCardProps {
  totals: PlatformTotals;
  enabledCount: number;
  totalPlatforms: number;
  tab?: ActiveTab | undefined;
  tabEnabled: boolean;
  onOpenPlatform: (id: PlatformId) => void;
}

export function HeroStatsCard({
  totals,
  enabledCount,
  totalPlatforms,
  tab,
  tabEnabled,
  onOpenPlatform,
}: HeroStatsCardProps) {
  const grandTotal = PLATFORMS.reduce((sum, platform) => sum + totals[platform.id], 0);
  const segments = PLATFORMS.filter((platform) => totals[platform.id] > 0);
  const tabPlatform = tab ? getPlatformInfo(tab.platform) : undefined;
  const tabChannel = tab?.channel
    ? formatChannelName(tab.status?.displayName ?? tab.channel)
    : tabPlatform?.name;
  const tabBlocked = tab?.status?.blocked ?? 0;

  return (
    <section className="ta-hero" aria-label="Blocked summary">
      <div className="ta-hero-body">
        <div className="ta-hero-top">
          <div className="ta-hero-stat">
            <span className="ta-hero-count">{formatStatCount(grandTotal)}</span>
            <span className="ta-hero-label">blocked</span>
          </div>
          <span className="ta-hero-meta">
            {enabledCount}/{totalPlatforms} on
          </span>
        </div>

        {segments.length > 0 && (
          <div className="ta-hero-bar" aria-hidden="true">
            {segments.map((platform) => (
              <span
                key={platform.id}
                className="ta-hero-seg"
                data-platform={platform.id}
                style={{ flexGrow: totals[platform.id] }}
                title={`${platform.name}: ${formatStatCount(totals[platform.id])}`}
              />
            ))}
          </div>
        )}
      </div>

      {tab && tabPlatform && tabEnabled && (
        <button type="button" className="ta-hero-live" onClick={() => onOpenPlatform(tab.platform)}>
          <span className="ta-hero-live-left">
            <PlatformIcon id={tab.platform} active size={16} />
            <span className="ta-hero-live-title">{tabChannel}</span>
          </span>
          <span className="ta-hero-live-right">
            <span>{formatStatCount(tabBlocked)} on tab</span>
            <Icon name="chevronRight" size={14} />
          </span>
        </button>
      )}
    </section>
  );
}
