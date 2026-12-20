import { getPlatformInfo } from '../../../shared/platforms.ts';
import type { Settings } from '../../../shared/settings.ts';
import { PlatformViewLayout } from '../../components/PlatformViewLayout.tsx';
import { SettingRow } from '../../components/SettingRow.tsx';
import { Icon } from '../../elements/Icon.tsx';
import { Switch } from '../../elements/Switch.tsx';
import type { ActiveTab } from '../usePopupState.ts';

interface TwitchViewProps {
  settings: Settings;
  tab?: ActiveTab | undefined;
  totalBlocked: number;
  busy: boolean;
  error: string;
  changed: boolean;
  onUpdate: (patch: Partial<Settings>) => Promise<boolean>;
  onReload: () => void;
  onBack: () => void;
}

const twitchPlatform = getPlatformInfo('twitch');

export function TwitchView({
  settings,
  tab,
  totalBlocked,
  busy,
  error,
  changed,
  onUpdate,
  onReload,
  onBack,
}: TwitchViewProps) {
  const channel = tab?.channel;
  const whitelisted = Boolean(channel && settings.whitelist.includes(channel));
  const video = Boolean(settings.stream && !whitelisted);
  const active = Boolean(settings.display || video);

  return (
    <PlatformViewLayout
      platform={twitchPlatform}
      settings={settings}
      tab={tab}
      totalBlocked={totalBlocked}
      active={active}
      busy={busy}
      error={error}
      changed={changed}
      cardLabel="Protection options"
      whitelisted={whitelisted}
      onToggleWhitelist={() => {
        if (!channel) return;
        void onUpdate({
          whitelist: whitelisted
            ? settings.whitelist.filter((name) => name !== channel)
            : [...settings.whitelist, channel],
        });
      }}
      indicator={{
        id: 'indicator',
        checked: settings.indicator,
        disabled: !settings.stream,
        description: settings.stream
          ? 'Show notice on player during ads'
          : 'Enable video ads first',
        previewId: 'preview',
        onToggle: (indicator) => void onUpdate({ indicator }),
      }}
      onReload={onReload}
      onBack={onBack}
    >
      <SettingRow
        icon={<Icon name="stream" />}
        title="Video ads"
        description="Pre-rolls, mid-rolls & VODs"
      >
        <Switch
          id="stream"
          checked={settings.stream}
          disabled={busy}
          onChange={(stream) => void onUpdate({ stream })}
        />
      </SettingRow>
      <SettingRow
        icon={<Icon name="display" />}
        title="Display ads"
        description="Banners, skins & overlays"
      >
        <Switch
          id="display"
          checked={settings.display}
          disabled={busy}
          onChange={(display) => void onUpdate({ display })}
        />
      </SettingRow>
    </PlatformViewLayout>
  );
}
