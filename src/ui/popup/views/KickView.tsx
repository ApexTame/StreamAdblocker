import { getPlatformInfo } from '../../../shared/platforms.ts';
import type { KickSettings, Settings } from '../../../shared/settings.ts';
import { PlatformViewLayout } from '../../components/PlatformViewLayout.tsx';
import { SettingRow } from '../../components/SettingRow.tsx';
import { Icon } from '../../elements/Icon.tsx';
import { Switch } from '../../elements/Switch.tsx';
import type { ActiveTab } from '../usePopupState.ts';

interface KickViewProps {
  settings: Settings;
  tab?: ActiveTab | undefined;
  totalBlocked: number;
  busy: boolean;
  error: string;
  changed: boolean;
  onUpdateKick: (patch: Partial<KickSettings>) => Promise<boolean>;
  onReload: () => void;
  onBack: () => void;
}

const kickPlatform = getPlatformInfo('kick');

export function KickView({
  settings,
  tab,
  totalBlocked,
  busy,
  error,
  changed,
  onUpdateKick,
  onReload,
  onBack,
}: KickViewProps) {
  const { kick } = settings;
  const channel = tab?.channel;
  const whitelisted = Boolean(channel && kick.whitelist.includes(channel));
  const videoEnabled = kick.live || kick.vod;
  const active = Boolean(kick.live || kick.vod || kick.endStream || kick.banners);

  return (
    <PlatformViewLayout
      platform={kickPlatform}
      settings={settings}
      tab={tab}
      totalBlocked={totalBlocked}
      active={active}
      busy={busy}
      error={error}
      changed={changed}
      cardLabel="Kick protection options"
      whitelisted={whitelisted}
      onToggleWhitelist={() => {
        if (!channel) return;
        void onUpdateKick({
          whitelist: whitelisted
            ? kick.whitelist.filter((name) => name !== channel)
            : [...kick.whitelist, channel],
        });
      }}
      indicator={{
        id: 'kick-indicator',
        checked: kick.indicator,
        disabled: !videoEnabled,
        description: videoEnabled
          ? 'Show notice on player during ads'
          : 'Enable live or VOD ads first',
        previewId: 'kick-preview',
        onToggle: (indicator) => void onUpdateKick({ indicator }),
      }}
      onReload={onReload}
      onBack={onBack}
    >
      <SettingRow
        icon={<Icon name="stream" />}
        title="Live ads"
        description="Pre-rolls & scheduled breaks"
      >
        <Switch
          id="kick-live"
          checked={kick.live}
          disabled={busy}
          onChange={(live) => void onUpdateKick({ live })}
        />
      </SettingRow>
      <SettingRow
        icon={<Icon name="vod" />}
        title="VOD ads"
        description="Video ads in past broadcasts"
      >
        <Switch
          id="kick-vod"
          checked={kick.vod}
          disabled={busy}
          onChange={(vod) => void onUpdateKick({ vod })}
        />
      </SettingRow>
      <SettingRow
        icon={<Icon name="endStream" />}
        title="End-of-stream ads"
        description="Ad player shown when a stream ends"
      >
        <Switch
          id="kick-end-stream"
          checked={kick.endStream}
          disabled={busy}
          onChange={(endStream) => void onUpdateKick({ endStream })}
        />
      </SettingRow>
      <SettingRow
        icon={<Icon name="display" />}
        title="Banner ads"
        description="Display banners on Kick"
      >
        <Switch
          id="kick-banners"
          checked={kick.banners}
          disabled={busy}
          onChange={(banners) => void onUpdateKick({ banners })}
        />
      </SettingRow>
    </PlatformViewLayout>
  );
}
