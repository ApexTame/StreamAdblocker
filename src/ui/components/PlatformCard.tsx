import { formatStatCount } from '../../shared/format.ts';
import type { PlatformId, PlatformInfo } from '../../shared/platforms.ts';
import { Icon } from '../elements/Icon.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';
import { Switch } from '../elements/Switch.tsx';

const PLATFORM_SUBTITLES: Record<PlatformId, string> = {
  twitch: 'Live, VOD & display',
  kick: 'Live, VOD & banners',
  peacock: 'Shows, Movies & Live',
  youtube: 'Video, Shorts & feed',
};

interface PlatformCardProps {
  platform: PlatformInfo;
  enabled: boolean;
  totalBlocked: number;
  disabled?: boolean | undefined;
  onToggle: (enabled: boolean) => void;
  onOpen: () => void;
}

export function PlatformCard({
  platform,
  enabled,
  totalBlocked,
  disabled,
  onToggle,
  onOpen,
}: PlatformCardProps) {
  const subtitle = !enabled
    ? 'Off'
    : totalBlocked > 0
      ? `${formatStatCount(totalBlocked)} blocked`
      : PLATFORM_SUBTITLES[platform.id];

  return (
    <div className="ta-platform-card" data-enabled={enabled}>
      <button
        type="button"
        className="ta-platform-trigger"
        disabled={!enabled}
        aria-label={enabled ? `Open ${platform.name} settings` : `${platform.name} is disabled`}
        onClick={onOpen}
      >
        <span className="ta-platform-icon">
          <PlatformIcon id={platform.id} active={enabled} size={20} />
        </span>
        <span className="ta-platform-copy">
          <span className="ta-platform-name">{platform.name}</span>
          <span className="ta-platform-sub">{subtitle}</span>
        </span>
        {enabled && (
          <span className="ta-platform-chevron" aria-hidden="true">
            <Icon name="chevronRight" size={14} />
          </span>
        )}
      </button>
      <div className="ta-platform-control">
        <Switch
          id={`platform-${platform.id}`}
          checked={enabled}
          disabled={disabled}
          label={`Enable ${platform.name}`}
          onChange={onToggle}
        />
      </div>
    </div>
  );
}
