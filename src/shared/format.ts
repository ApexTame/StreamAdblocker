export function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return Math.floor(safe / 60) + ':' + String(safe % 60).padStart(2, '0');
}

export function formatBadgeCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  if (n <= 0) return '';
  if (n < 1000) return String(n);
  if (n < 10_000) return `${Math.floor(n / 100) / 10}k`;
  if (n < 100_000) return `${Math.floor(n / 1000)}k`;
  return '99k+';
}

export function formatStatCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  if (n < 10_000) return n.toLocaleString('en-US');
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function formatChannelName(name: string): string {
  const trimmed = name.trim();
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function formatResolution(height: number): string | undefined {
  if (!Number.isFinite(height) || height < 10 || height > 9999) return undefined;
  return `${Math.round(height)}p`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  if (total <= 0) return '';
  if (total < 60) return `${total}s`;
  if (total < 3_600) {
    const minutes = Math.floor(total / 60);
    const secs = total % 60;
    return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  }
  if (total < 86_400) {
    const hours = Math.floor(total / 3_600);
    const minutes = Math.floor((total % 3_600) / 60);
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}
