import { useState } from 'react';
import { formatChannelName } from '../../shared/format.ts';
import { getPlatformInfo } from '../../shared/platforms.ts';
import { Button } from '../elements/Button.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';
import type { TabSummary } from '../popup/tabSummary.ts';
import type { ActiveTab } from '../popup/usePopupState.ts';

interface TabCardProps {
  tab: ActiveTab;
  summary: TabSummary;
  allowed: boolean;
  busy: boolean;
  onToggleAllowed?: (() => void) | undefined;
}

export function TabCard({ tab, summary, allowed, busy, onToggleAllowed }: TabCardProps) {
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const { channel, status } = tab;
  const title = channel
    ? formatChannelName(status?.displayName ?? channel)
    : getPlatformInfo(tab.platform).name;
  const avatar = status?.avatar && status.avatar !== failedAvatar ? status.avatar : undefined;

  return (
    <section className="ta-hero" aria-label="Current tab">
      {avatar ? (
        <img
          className="ta-hero-avatar"
          src={avatar}
          alt=""
          width="40"
          height="40"
          referrerPolicy="no-referrer"
          onError={() => setFailedAvatar(avatar)}
        />
      ) : (
        <span className="ta-hero-avatar">
          <PlatformIcon id={tab.platform} size={20} />
        </span>
      )}
      <div className="ta-hero-copy">
        <h2 className="ta-truncate" title={title}>
          {title}
        </h2>
        <p className="ta-hero-status" data-tone={summary.tone} role="status">
          {summary.text}
        </p>
      </div>
      {onToggleAllowed && (
        <Button
          variant={allowed ? 'primary' : 'secondary'}
          disabled={busy}
          aria-label={allowed ? `Block ads on ${title}` : `Allow ads on ${title}`}
          title={
            allowed
              ? 'Start blocking video ads on this channel again'
              : 'Stop blocking video ads on this channel'
          }
          onClick={onToggleAllowed}
        >
          {allowed ? 'Block ads' : 'Allow ads'}
        </Button>
      )}
    </section>
  );
}
