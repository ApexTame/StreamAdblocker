import { formatTime } from '../../shared/format.ts';
import { describeBlockedAds } from '../../shared/live.ts';

export function PlayerNotification() {
  return (
    <div className="ta-badge" role="status">
      <span className="ta-badge-ads">{describeBlockedAds()}</span>
      <span className="ta-badge-fallback" />
      <span className="ta-badge-quality" />
      <time aria-hidden="true">{formatTime(0)}</time>
    </div>
  );
}
