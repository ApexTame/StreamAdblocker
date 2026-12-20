import { getPlatformInfo } from '../../../shared/platforms.ts';
import type { PeacockSettings, Settings } from '../../../shared/settings.ts';
import { PlatformViewLayout } from '../../components/PlatformViewLayout.tsx';
import { SettingRow } from '../../components/SettingRow.tsx';
import { Icon } from '../../elements/Icon.tsx';
import { Switch } from '../../elements/Switch.tsx';
import type { ActiveTab } from '../usePopupState.ts';

interface PeacockViewProps {
  settings: Settings;
  tab?: ActiveTab | undefined;
  totalBlocked: number;
  busy: boolean;
  error: string;
  changed: boolean;
  onUpdatePeacock: (patch: Partial<PeacockSettings>) => Promise<boolean>;
  onReload: () => void;
  onBack: () => void;
}

const peacockPlatform = getPlatformInfo('peacock');

export function PeacockView({
  settings,
  tab,
  totalBlocked,
  busy,
  error,
  changed,
  onUpdatePeacock,
  onReload,
  onBack,
}: PeacockViewProps) {
  const { peacock } = settings;
  const active = Boolean(peacock.vod || peacock.live);

  return (
    <PlatformViewLayout
      platform={peacockPlatform}
      settings={settings}
      tab={tab}
      totalBlocked={totalBlocked}
      active={active}
      busy={busy}
      error={error}
      changed={changed}
      cardLabel="Peacock protection options"
      idleLabel="No active video"
      onReload={onReload}
      onBack={onBack}
    >
      <SettingRow
        icon={<Icon name="vod" />}
        title="Shows & Movies"
        description="Pre-rolls, mid-rolls & pause ads"
      >
        <Switch
          id="peacock-vod"
          checked={peacock.vod}
          disabled={busy}
          onChange={(vod) => void onUpdatePeacock({ vod })}
        />
      </SettingRow>
      <SettingRow
        icon={<Icon name="stream" />}
        title="Live & Sports"
        description="Pre-rolls & ads on live channels"
      >
        <Switch
          id="peacock-live"
          checked={peacock.live}
          disabled={busy}
          onChange={(live) => void onUpdatePeacock({ live })}
        />
      </SettingRow>
    </PlatformViewLayout>
  );
}
