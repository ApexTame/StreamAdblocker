import { useState } from 'react';
import { Icon } from '../elements/Icon.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';
import type { LiveDetails, TabSummary } from '../popup/tabSummary.ts';
import type { ActiveTab } from '../popup/power.ts';

interface PowerPanelProps {
  tab?: ActiveTab | undefined;
  on: boolean;
  paused: boolean;
  summary: TabSummary;
  live?: LiveDetails | undefined;
  busy: boolean;
  onToggle?: (() => void) | undefined;
}

export function PowerPanel({ tab, on, paused, summary, live, busy, onToggle }: PowerPanelProps) {
  const subscribed = tab?.status?.state === 'subscribed';
  const heading = paused ? 'Blocking is paused' : on ? 'Blocking is on' : 'Blocking is off';
  const action = on ? 'Stop blocking' : paused ? 'Resume blocking' : 'Start blocking';
  const hasInfo = Boolean(live?.adType || live?.method);
  const hasMetrics = Boolean(live?.resolution || live?.remaining);

  return (
    <section className="ta-power" aria-label="Current tab">
      {subscribed ? (
        <span className="ta-power-button" data-subscribed>
          <Icon name="subscribed" size={46} />
        </span>
      ) : (
        <button
          type="button"
          className="ta-power-button"
          aria-pressed={onToggle ? on : undefined}
          aria-label={tab || !onToggle ? 'Block ads here' : 'Block ads on all platforms'}
          title={onToggle ? action : summary.text}
          disabled={busy || !onToggle}
          onClick={onToggle}
        >
          <Icon name="power" size={46} />
        </button>
      )}
      <h2>{subscribed ? 'You’re subscribed' : onToggle ? heading : 'Current tab'}</h2>
      <p className="ta-power-line" data-tone={summary.tone} role="status">
        {tab && <TabPicture tab={tab} />}
        <span className="ta-truncate" title={summary.text}>
          {summary.text}
        </span>
        {summary.detail && (
          <>
            <span className="ta-power-sep" aria-hidden="true">
              ·
            </span>
            <span className="ta-power-detail" title="Time saved here">
              {summary.detail}
            </span>
          </>
        )}
      </p>
      {live && (
        <div className="ta-live" aria-label="Live blocking details">
          {hasInfo && (
            <span className="ta-live-kind">
              {live.adType && (
                <span className="ta-live-type" title="Ad type">
                  {live.adType}
                </span>
              )}
              {live.adType && live.method && (
                <span className="ta-live-sep" aria-hidden="true">
                  ·
                </span>
              )}
              {live.method && (
                <span className="ta-live-method" title="Blocking method">
                  {live.method}
                </span>
              )}
            </span>
          )}
          {hasMetrics && (
            <span className="ta-live-metrics">
              {live.resolution && (
                <span className="ta-live-resolution" title="Actual playback resolution">
                  {live.resolution}
                </span>
              )}
              {live.remaining && (
                <time className="ta-live-time" title="Remaining ad duration">
                  {live.remaining}
                </time>
              )}
            </span>
          )}
        </div>
      )}
    </section>
  );
}

function TabPicture({ tab }: { tab: ActiveTab }) {
  const [failed, setFailed] = useState<string>();
  const avatar = tab.status?.avatar;
  if (!avatar || avatar === failed) return <PlatformIcon id={tab.platform} />;

  return <img src={avatar} alt="" referrerPolicy="no-referrer" onError={() => setFailed(avatar)} />;
}
