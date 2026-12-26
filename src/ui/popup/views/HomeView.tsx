import { useState } from 'react';
import { formatStatCount } from '../../../shared/format.ts';
import { getPlatformInfo, PLATFORMS, type PlatformId } from '../../../shared/platforms.ts';
import type { PlatformTotals, Settings } from '../../../shared/settings.ts';
import { FooterBar } from '../../components/FooterBar.tsx';
import { PauseOption } from '../../components/PauseOption.tsx';
import { PlatformOptions } from '../../components/PlatformOptions.tsx';
import { PlatformTabs } from '../../components/PlatformTabs.tsx';
import { PowerPanel } from '../../components/PowerPanel.tsx';
import { ReloadNotice } from '../../components/ReloadNotice.tsx';
import { ThemeButton } from '../../components/ThemeButton.tsx';
import { BrandMark } from '../../elements/BrandMark.tsx';
import { isPlatformBlocking, platformOptions, setPlatformEnabled } from '../options.ts';
import { readPause, setPause } from '../pause.ts';
import { isBlockingHere, setBlockingHere } from '../power.ts';
import { summarizeTab } from '../tabSummary.ts';
import type { ActiveTab, ReloadTarget } from '../usePopupState.ts';

interface HomeViewProps {
  settings: Settings;
  totals: PlatformTotals;
  tab?: ActiveTab | undefined;
  changed?: ReloadTarget | undefined;
  busy: boolean;
  error: string;
  returning: boolean;
  onSave: (next: Settings, reloadTarget?: ReloadTarget) => void;
  onOpenChangelog: () => void;
  onReload: () => void;
}

function describeTarget(target: ReloadTarget): string {
  return target === 'all' ? 'open pages' : getPlatformInfo(target).name;
}

export function HomeView({
  settings,
  totals,
  tab,
  changed,
  busy,
  error,
  returning,
  onSave,
  onOpenChangelog,
  onReload,
}: HomeViewProps) {
  const [picked, setPicked] = useState<PlatformId>();
  const selected = picked ?? tab?.platform ?? 'twitch';
  const total = PLATFORMS.reduce((sum, { id }) => sum + totals[id], 0);

  const on = isBlockingHere(settings, tab);
  const pausedUntil = tab ? readPause(settings, tab.platform) : 0;
  const paused = on && pausedUntil > 0;
  const active = on && !paused;
  // Until the tab answers, the button could not tell a channel from its platform.
  const canToggle = !tab || tab.status !== undefined;

  function togglePower() {
    const next = paused ? settings : setBlockingHere(settings, !on, tab);
    onSave(tab ? setPause(next, tab.platform, 0) : next, tab?.platform ?? 'all');
  }

  return (
    <main className="ta-popup">
      <header className="ta-header">
        <BrandMark />
        <h1>Stream Adblocker</h1>
        <span className="ta-total">{total > 0 && `${formatStatCount(total)} blocked`}</span>
        <ThemeButton />
      </header>

      <PowerPanel
        tab={tab}
        on={active}
        paused={paused}
        summary={summarizeTab(tab, on, pausedUntil)}
        busy={busy}
        onToggle={canToggle ? togglePower : undefined}
      />

      <PlatformTabs
        isOn={(id) => settings.platforms[id] && readPause(settings, id) === 0}
        selected={selected}
        onSelect={setPicked}
      />

      <PlatformOptions
        platform={getPlatformInfo(selected)}
        enabled={settings.platforms[selected]}
        blocked={totals[selected]}
        counts={active && tab?.platform === selected ? tab.status?.kinds : undefined}
        options={platformOptions(settings, selected)}
        busy={busy}
        onToggle={(enabled) => onSave(setPlatformEnabled(settings, selected, enabled), selected)}
        onToggleOption={(option, checked) =>
          onSave(option.set(checked), option.notice ? undefined : selected)
        }
      >
        <PauseOption
          key={selected}
          name={getPlatformInfo(selected).name}
          until={readPause(settings, selected)}
          available={isPlatformBlocking(settings, selected)}
          busy={busy}
          onPause={(until) => onSave(setPause(settings, selected, until), selected)}
        />
      </PlatformOptions>

      {/* One takes the place of the other, because both do not fit into the browser's 600px. */}
      {changed || error ? (
        <ReloadNotice
          target={changed && describeTarget(changed)}
          error={error}
          canReload={Boolean(tab && tab.platform === changed)}
          busy={busy}
          onReload={onReload}
        />
      ) : (
        <FooterBar returning={returning} onOpenChangelog={onOpenChangelog} />
      )}
    </main>
  );
}
