import { getPlatformInfo } from '../../../shared/platforms.ts';
import type { Settings, YouTubeSettings } from '../../../shared/settings.ts';
import { PlatformViewLayout } from '../../components/PlatformViewLayout.tsx';
import { SettingRow } from '../../components/SettingRow.tsx';
import { Icon } from '../../elements/Icon.tsx';
import { Switch } from '../../elements/Switch.tsx';
import type { ActiveTab } from '../usePopupState.ts';

interface YouTubeViewProps {
  settings: Settings;
  tab?: ActiveTab | undefined;
  totalBlocked: number;
  busy: boolean;
  error: string;
  changed: boolean;
  onUpdateYouTube: (patch: Partial<YouTubeSettings>) => Promise<boolean>;
  onReload: () => void;
  onBack: () => void;
}

const youtubePlatform = getPlatformInfo('youtube');

export function YouTubeView({
  settings,
  tab,
  totalBlocked,
  busy,
  error,
  changed,
  onUpdateYouTube,
  onReload,
  onBack,
}: YouTubeViewProps) {
  const { youtube } = settings;
  const active = Boolean(youtube.video || youtube.banners);

  return (
    <PlatformViewLayout
      platform={youtubePlatform}
      settings={settings}
      tab={tab}
      totalBlocked={totalBlocked}
      active={active}
      busy={busy}
      error={error}
      changed={changed}
      cardLabel="YouTube protection options"
      idleLabel="No active video"
      livePreview={false}
      indicatorId="youtube-indicator"
      indicatorChecked={youtube.indicator}
      indicatorDisabled={!youtube.video}
      indicatorDescription={
        youtube.video ? 'Show notice on player during ads' : 'Enable video ads first'
      }
      onToggleIndicator={(indicator) => void onUpdateYouTube({ indicator })}
      previewId="youtube-preview"
      onReload={onReload}
      onBack={onBack}
    >
      <SettingRow
        icon={<Icon name="stream" />}
        title="Video ads"
        description="Pre-rolls, mid-rolls & Shorts ads"
      >
        <Switch
          id="youtube-video"
          checked={youtube.video}
          disabled={busy}
          onChange={(video) => void onUpdateYouTube({ video })}
        />
      </SettingRow>
      <SettingRow
        icon={<Icon name="display" />}
        title="Page & feed ads"
        description="Sponsored cards, masthead & banners"
      >
        <Switch
          id="youtube-banners"
          checked={youtube.banners}
          disabled={busy}
          onChange={(banners) => void onUpdateYouTube({ banners })}
        />
      </SettingRow>
    </PlatformViewLayout>
  );
}
