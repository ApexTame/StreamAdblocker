import { useEffect, useState } from 'react';
import { api } from '../../shared/api.ts';
import type { Settings } from '../../shared/settings.ts';
import type { TabStatus } from '../../shared/types.ts';
import { Button } from '../elements/Button.tsx';

const GITHUB_URL = 'https://github.com/ApexTame/StreamAdblocker';
const manifest = api.runtime.getManifest();
const browser = location.protocol === 'moz-extension:' ? 'Firefox' : 'Chromium';

function buildDebugInfo(settings: Settings, status?: TabStatus) {
  const { platforms, stream, display, indicator, kick, peacock, youtube } = settings;
  // Never serialize the tab URL, channel name or whitelist.
  return {
    version: manifest.version,
    browser,
    platforms,
    twitch: { stream, display, indicator },
    kick: {
      live: kick.live,
      vod: kick.vod,
      endStream: kick.endStream,
      banners: kick.banners,
      indicator: kick.indicator,
    },
    peacock: {
      vod: peacock.vod,
      live: peacock.live,
    },
    youtube: {
      video: youtube.video,
      banners: youtube.banners,
    },
    state: status?.state ?? 'unknown',
    source: status?.source,
    adPlaying: status?.adPlaying,
    blocked: status?.blocked,
    backups: status?.backups,
    totalBlocked: status?.totalBlocked,
  };
}

interface FooterBarProps {
  settings: Settings;
  status?: TabStatus | undefined;
  returning: boolean;
  onOpenChangelog: () => void;
}

export function FooterBar({ settings, status, returning, onOpenChangelog }: FooterBarProps) {
  const [result, setResult] = useState('');

  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(''), 2500);
    return () => window.clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(buildDebugInfo(settings, status), null, 2),
      );
      setResult('Copied');
    } catch {
      setResult('Copy failed');
    }
  }

  return (
    <footer className="ta-footer">
      <Button variant="text" autoFocus={returning} onClick={onOpenChangelog}>
        What’s new
      </Button>
      <a className="ta-btn" data-variant="text" href={GITHUB_URL} target="_blank" rel="noreferrer">
        GitHub
      </a>
      <Button
        variant="text"
        onClick={copy}
        title="Copies version, settings and blocking counts only"
      >
        <span role="status">{result || 'Copy debug info'}</span>
      </Button>
      <span className="ta-version">v{manifest.version}</span>
    </footer>
  );
}
