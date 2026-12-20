import { useState } from 'react';
import { formatChannelName, formatStatCount } from '../../shared/format.ts';
import type { BlockSource, TabStatus } from '../../shared/types.ts';
import { Button } from '../elements/Button.tsx';
import { Card } from '../elements/Card.tsx';
import { Icon } from '../elements/Icon.tsx';

const sourceLabels: Record<BlockSource, string> = {
  backup: 'HD Backup',
  archive: 'Archive HD',
  blank: 'Blocking ad',
  csai: 'Blocking ad',
  embed: 'Ad prevented',
  live: 'Live blocked',
  vod: 'VOD blocked',
  endStream: 'Ad blocked',
  banners: 'Banner blocked',
  video: 'Ad blocked',
};

interface ChannelCardProps {
  platformName?: string;
  idleLabel?: string;
  hasTab: boolean;
  channel?: string | undefined;
  status?: TabStatus | undefined;
  totalBlocked: number;
  whitelisted?: boolean;
  busy: boolean;
  onToggleWhitelist?: (() => void) | undefined;
}

export function ChannelCard({
  platformName = 'Twitch',
  idleLabel = 'No active stream',
  hasTab,
  channel,
  status,
  totalBlocked,
  whitelisted = false,
  busy,
  onToggleWhitelist,
}: ChannelCardProps) {
  const [failedAvatar, setFailedAvatar] = useState<string>();

  const subscribed = status?.state === 'subscribed';
  const chip = subscribed
    ? { state: 'subscribed', label: 'Subscribed' }
    : whitelisted
      ? { state: 'whitelisted', label: 'Whitelisted' }
      : status?.adPlaying
        ? { state: 'alert', label: 'Ad playing' }
        : status?.state === 'off'
          ? { state: 'off', label: 'Video off' }
          : status?.state === 'blocking'
            ? {
                state: 'blocking',
                label: status.source ? sourceLabels[status.source] : 'Blocking ads',
              }
            : undefined;

  const channelLabel = channel ? formatChannelName(status?.displayName ?? channel) : undefined;
  const avatar = status?.avatar && status.avatar !== failedAvatar ? status.avatar : undefined;
  const count = hasTab ? (status?.blocked ?? 0) : totalBlocked;
  const countLabel = count === 1 ? '1 ad blocked' : `${formatStatCount(count)} ads blocked`;
  const subtitle = subscribed ? 'Adblocker disabled' : hasTab ? countLabel : `${countLabel} total`;

  return (
    <Card label="Channel protection">
      <div className="ta-channel-body">
        <div className="ta-channel-identity">
          {channelLabel &&
            (avatar ? (
              <img
                className="ta-channel-avatar"
                src={avatar}
                alt=""
                width="34"
                height="34"
                referrerPolicy="no-referrer"
                onError={() => setFailedAvatar(avatar)}
              />
            ) : (
              <span className="ta-channel-avatar ta-channel-fallback" aria-hidden="true">
                {channelLabel.charAt(0)}
              </span>
            ))}
          <div className="ta-channel-meta">
            <h2 title={channelLabel}>{channelLabel || (hasTab ? platformName : idleLabel)}</h2>
            <span className="ta-channel-sub">{subtitle}</span>
          </div>
        </div>
        {chip && (
          <span className="ta-chip" data-state={chip.state}>
            {chip.label}
          </span>
        )}
      </div>

      {channel && channelLabel && onToggleWhitelist && !subscribed && (
        <Button
          variant={whitelisted ? 'row-accent' : 'row'}
          disabled={busy}
          title="Whitelisting allows video ads on this channel while display ad filtering stays active."
          onClick={onToggleWhitelist}
        >
          <Icon name={whitelisted ? 'protect' : 'allow'} size={15} />
          {whitelisted ? `Resume blocking on ${channelLabel}` : `Allow ads on ${channelLabel}`}
        </Button>
      )}
    </Card>
  );
}
