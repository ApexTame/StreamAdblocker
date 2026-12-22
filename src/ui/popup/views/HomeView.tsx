import { useState } from 'react';
import { formatStatCount } from '../../../shared/format.ts';
import { getPlatformInfo, PLATFORMS, type PlatformId } from '../../../shared/platforms.ts';
import type { PlatformTotals, Settings } from '../../../shared/settings.ts';
import { FooterBar } from '../../components/FooterBar.tsx';
import { PlatformRow } from '../../components/PlatformRow.tsx';
import { ReloadNotice } from '../../components/ReloadNotice.tsx';
import { TabCard } from '../../components/TabCard.tsx';
import { BrandMark } from '../../elements/BrandMark.tsx';
import {
  isChannelAllowed,
  isPlatformBlocking,
  platformOptions,
  setChannelAllowed,
  setPlatformEnabled,
  supportsAllowList,
} from '../options.ts';
import { summarizeTab } from '../tabSummary.ts';
import type { ActiveTab } from '../usePopupState.ts';

interface HomeViewProps {
  settings: Settings;
  totals: PlatformTotals;
  tab?: ActiveTab | undefined;
  changedPlatform?: PlatformId | undefined;
  busy: boolean;
  error: string;
  returning: boolean;
  onSave: (next: Settings, reloadTarget?: PlatformId) => void;
  onOpenChangelog: () => void;
  onReload: () => void;
}

export function HomeView({
  settings,
  totals,
  tab,
  changedPlatform,
  busy,
  error,
  returning,
  onSave,
  onOpenChangelog,
  onReload,
}: HomeViewProps) {
  const [openPlatform, setOpenPlatform] = useState<PlatformId>();
  const total = PLATFORMS.reduce((sum, platform) => sum + totals[platform.id], 0);

  const allowed = Boolean(tab?.channel && isChannelAllowed(settings, tab.platform, tab.channel));

  const blocking = Boolean(tab && isPlatformBlocking(settings, tab.platform));

  function allowToggle({ platform, channel, status }: ActiveTab) {
    if (!channel || !supportsAllowList(platform)) return;
    if (!blocking || status?.state === 'subscribed') return;
    return () => onSave(setChannelAllowed(settings, platform, channel, !allowed), platform);
  }

  return (
    <main className="ta-popup">
      <header className="ta-header">
        <BrandMark />
        <h1>Stream Adblocker</h1>
      </header>

      {tab ? (
        <TabCard
          tab={tab}
          summary={summarizeTab(tab.status, {
            blocking,
            allowed,
          })}
          allowed={allowed}
          busy={busy}
          onToggleAllowed={allowToggle(tab)}
        />
      ) : (
        <section className="ta-hero" aria-label="Total blocked">
          <p className="ta-hero-total">
            <strong>{formatStatCount(total)}</strong> {total === 1 ? 'ad blocked' : 'ads blocked'}
          </p>
        </section>
      )}

      <section className="ta-platforms" aria-label="Platforms">
        {PLATFORMS.map((platform) => {
          const enabled = settings.platforms[platform.id];
          const open = enabled && openPlatform === platform.id;
          return (
            <PlatformRow
              key={platform.id}
              platform={platform}
              enabled={enabled}
              open={open}
              blocked={totals[platform.id]}
              options={platformOptions(settings, platform.id)}
              busy={busy}
              onToggle={(on) => onSave(setPlatformEnabled(settings, platform.id, on), platform.id)}
              onToggleOpen={() => setOpenPlatform(open ? undefined : platform.id)}
              onToggleOption={(option, on) =>
                onSave(option.set(on), option.notice ? undefined : platform.id)
              }
            />
          );
        })}
      </section>

      <ReloadNotice
        platformName={changedPlatform && getPlatformInfo(changedPlatform).name}
        error={error}
        canReload={Boolean(changedPlatform && tab?.platform === changedPlatform)}
        busy={busy}
        onReload={onReload}
      />

      <FooterBar
        settings={settings}
        status={tab?.status}
        returning={returning}
        onOpenChangelog={onOpenChangelog}
      />
    </main>
  );
}
