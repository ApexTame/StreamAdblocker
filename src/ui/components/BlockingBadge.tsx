import { formatTime } from '../../shared/format.ts';

export function BlockingBadge() {
  return (
    <div className="ta-badge" role="status">
      <span>Blocking ads</span>
      <time aria-hidden="true">{formatTime(0)}</time>
    </div>
  );
}
