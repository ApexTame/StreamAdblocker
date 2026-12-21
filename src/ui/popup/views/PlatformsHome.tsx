import { getPlatformInfo, PLATFORMS, type PlatformId } from '../../../shared/platforms.ts';
import type { PlatformTotals, Settings } from '../../../shared/settings.ts';
import { HeroStatsCard } from '../../components/HeroStatsCard.tsx';
import { PlatformCard } from '../../components/PlatformCard.tsx';
import { ReloadNotice } from '../../components/ReloadNotice.tsx';
import { BrandMark } from '../../elements/BrandMark.tsx';
import { Button } from '../../elements/Button.tsx';
import { Icon } from '../../elements/Icon.tsx';
import type { ActiveTab } from '../usePopupState.ts';

const GITHUB_URL = 'https://github.com/ApexTame/StreamAdblocker';

interface PlatformsHomeProps {
  settings: Settings;
  totals: PlatformTotals;
  tab?: ActiveTab | undefined;
  canReload: boolean;
  changedPlatform?: PlatformId | undefined;
  busy: boolean;
  error: string;
  onTogglePlatform: (id: PlatformId, enabled: boolean) => void;
  onOpenPlatform: (id: PlatformId) => void;
  onOpenChangelog: () => void;
  onReload: () => void;
}

export function PlatformsHome({
  settings,
  totals,
  tab,
  canReload,
  changedPlatform,
  busy,
  error,
  onTogglePlatform,
  onOpenPlatform,
  onOpenChangelog,
  onReload,
}: PlatformsHomeProps) {
  const enabledCount = PLATFORMS.filter((platform) => settings.platforms[platform.id]).length;

  return (
    <main className="ta-popup ta-home">
      <header className="ta-header">
        <div className="ta-header-title">
          <BrandMark />
          <h1>Stream Adblocker</h1>
        </div>
        <div className="ta-home-actions">
          <Button
            variant="icon"
            aria-label="Open changelog"
            title="Changelog"
            onClick={onOpenChangelog}
          >
            <Icon name="changelog" size={15} />
          </Button>
          <a
            className="ta-icon-link"
            href={GITHUB_URL}
            target="_blank"
            rel="noreferrer"
            aria-label="GitHub repository"
            title="GitHub"
          >
            <Icon name="github" size={15} />
          </a>
        </div>
      </header>

      <HeroStatsCard
        totals={totals}
        enabledCount={enabledCount}
        totalPlatforms={PLATFORMS.length}
        tab={tab}
        tabEnabled={Boolean(tab && settings.platforms[tab.platform])}
        onOpenPlatform={onOpenPlatform}
      />

      <section className="ta-section" aria-label="Platforms">
        <p className="ta-section-heading">Platforms</p>
        <div className="ta-platform-list">
          {PLATFORMS.map((platform) => (
            <PlatformCard
              key={platform.id}
              platform={platform}
              enabled={settings.platforms[platform.id]}
              totalBlocked={totals[platform.id]}
              disabled={busy}
              onToggle={(enabled) => onTogglePlatform(platform.id, enabled)}
              onOpen={() => onOpenPlatform(platform.id)}
            />
          ))}
        </div>
      </section>

      <ReloadNotice
        platformName={changedPlatform ? getPlatformInfo(changedPlatform).name : undefined}
        error={error}
        showReload={Boolean(changedPlatform)}
        canReload={canReload}
        busy={busy}
        onReload={onReload}
      />
    </main>
  );
}
