import mark from '../../../assets/icons/mark.svg?inline';
import { formatDuration, formatStatCount } from '../../../shared/format.ts';
import { getPlatformInfo, PLATFORMS, type PlatformId } from '../../../shared/platforms.ts';
import type { PlatformTotals, Settings } from '../../../shared/settings.ts';
import { FooterBar } from '../../components/FooterBar.tsx';
import { PauseOption } from '../../components/PauseOption.tsx';
import { PlatformOptions } from '../../components/PlatformOptions.tsx';
import { PlatformTabs } from '../../components/PlatformTabs.tsx';
import { PowerPanel } from '../../components/PowerPanel.tsx';
import { ReloadNotice } from '../../components/ReloadNotice.tsx';
import { ThemeButton } from '../../components/ThemeButton.tsx';
import { isPlatformBlocking, platformOptions, setPlatformEnabled } from '../options.ts';
import { readPause, setPause } from '../pause.ts';
import { canTogglePower, isBlockingHere, setBlockingHere, type PopupTarget } from '../power.ts';
import { summarizeTab } from '../tabSummary.ts';
import type { PopupAction } from '../usePopupState.ts';

interface HomeViewProps {
  settings: Settings;
  totals: PlatformTotals;
  timeSaved: PlatformTotals;
  target: PopupTarget;
  picked: PlatformId | undefined;
  onSelect: (id: PlatformId) => void;
  changed: PlatformId | 'all' | undefined;
  busy: boolean;
  error: string;
  returning: boolean;
  onSave: (next: Settings, action: PopupAction) => void;
  onOpenChangelog: () => void;
  onReload: (() => void) | undefined;
}

export function HomeView({
  settings,
  totals,
  timeSaved,
  target,
  picked,
  onSelect,
  changed,
  busy,
  error,
  returning,
  onSave,
  onOpenChangelog,
  onReload,
}: HomeViewProps) {
  const tab = target && target !== 'all' ? target : undefined;
  const selected = picked ?? tab?.platform ?? 'twitch';
  const optionsBusy = busy || (target === undefined && !picked);
  const total = PLATFORMS.reduce((sum, { id }) => sum + totals[id], 0);
  const totalSaved = PLATFORMS.reduce((sum, { id }) => sum + timeSaved[id], 0);
  const totalSavedText = formatDuration(totalSaved);

  const canToggle = canTogglePower(target);
  const on = isBlockingHere(settings, target);
  const pausedUntil = tab ? readPause(settings, tab.platform) : 0;
  const paused = on && pausedUntil > 0;
  const active = canToggle && on && !paused;

  function togglePower() {
    const next =
      paused && tab ? setPause(settings, tab.platform, 0) : setBlockingHere(settings, !on, target);
    onSave(next, { type: 'power', intent: paused ? 'resume' : on ? 'off' : 'on' });
  }

  function toggle(next: Settings, option: string, checked: boolean) {
    onSave(next, { type: 'toggle', platform: selected, option, checked });
  }

  return (
    <main className="ta-popup">
      <header className="ta-header">
        <img src={mark} alt="" width={26} height={26} />
        <h1>Stream Adblocker</h1>
        <span className="ta-total">
          {total > 0 && (
            <span className="ta-total-blocked">{`${formatStatCount(total)} blocked`}</span>
          )}
          {totalSavedText && (
            <span className="ta-total-saved" title="Time saved from known ad durations">
              {`${totalSavedText} saved`}
            </span>
          )}
        </span>
        <ThemeButton />
      </header>

      <PowerPanel
        tab={tab}
        on={active}
        paused={paused}
        summary={summarizeTab(target, on, pausedUntil)}
        busy={busy}
        onToggle={canToggle ? togglePower : undefined}
      />

      <PlatformTabs
        isOn={(id) => isPlatformBlocking(settings, id) && readPause(settings, id) === 0}
        selected={selected}
        onSelect={onSelect}
      />

      <PlatformOptions
        platform={getPlatformInfo(selected)}
        enabled={settings.platforms[selected]}
        blocked={totals[selected]}
        savedSec={timeSaved[selected]}
        counts={active && tab?.platform === selected ? tab.status?.kinds : undefined}
        options={platformOptions(settings, selected)}
        busy={optionsBusy}
        onToggle={(on) => toggle(setPlatformEnabled(settings, selected, on), 'enabled', on)}
        onToggleOption={(option, on) => toggle(option.set(on), option.id, on)}
      >
        <PauseOption
          key={selected}
          name={getPlatformInfo(selected).name}
          until={readPause(settings, selected)}
          available={isPlatformBlocking(settings, selected)}
          busy={optionsBusy}
          onPause={(until) =>
            onSave(setPause(settings, selected, until), {
              type: 'pause',
              platform: selected,
              until,
            })
          }
        />
      </PlatformOptions>

      {/* One takes the place of the other, because both do not fit into the browser's 600px. */}
      {changed || error ? (
        <ReloadNotice
          target={changed === 'all' ? 'open pages' : changed && getPlatformInfo(changed).name}
          error={error}
          busy={busy}
          onReload={onReload}
        />
      ) : (
        <FooterBar returning={returning} onOpenChangelog={onOpenChangelog} />
      )}
    </main>
  );
}
