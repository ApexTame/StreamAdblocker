import { formatTime } from '../../shared/format.ts';
import { describeBlockedAds } from '../../shared/live.ts';

/** Rendered at build time. The ring stands in for the mark once the end of the break is known. */
export function PlayerNotification({ mark }: { mark: string }) {
  return (
    <div className="ta-badge" role="status">
      <span
        className="ta-badge-mark"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: mark }}
      />
      <svg className="ta-badge-ring" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.75" />
        <circle cx="8" cy="8" r="6.75" pathLength="1" />
      </svg>
      <span className="ta-badge-details">
        <span>
          <span className="ta-badge-ads">{describeBlockedAds()}</span>
          <span className="ta-badge-fallback" />
          <span className="ta-badge-quality" />
        </span>
      </span>
      <time aria-hidden="true">{formatTime(0)}</time>
    </div>
  );
}
