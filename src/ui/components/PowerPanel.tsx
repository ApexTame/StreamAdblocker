import { useState } from 'react';
import { Icon } from '../elements/Icon.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';
import type { TabSummary } from '../popup/tabSummary.ts';
import type { ActiveTab } from '../popup/power.ts';

interface PowerPanelProps {
  tab?: ActiveTab | undefined;
  on: boolean;
  paused: boolean;
  summary: TabSummary;
  busy: boolean;
  onToggle?: (() => void) | undefined;
}

export function PowerPanel({ tab, on, paused, summary, busy, onToggle }: PowerPanelProps) {
  const subscribed = tab?.status?.state === 'subscribed';
  const heading = paused ? 'Blocking is paused' : on ? 'Blocking is on' : 'Blocking is off';
  const action = on ? 'Stop blocking' : paused ? 'Resume blocking' : 'Start blocking';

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
    </section>
  );
}

function TabPicture({ tab }: { tab: ActiveTab }) {
  const [failed, setFailed] = useState<string>();
  const avatar = tab.status?.avatar;
  if (!avatar || avatar === failed) return <PlatformIcon id={tab.platform} />;

  return <img src={avatar} alt="" referrerPolicy="no-referrer" onError={() => setFailed(avatar)} />;
}
