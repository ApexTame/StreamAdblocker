import { useEffect, useState } from 'react';
import { api } from '../../shared/api.ts';
import type { Settings } from '../../shared/settings.ts';
import type { TabStatus } from '../../shared/types.ts';
import { Button } from '../elements/Button.tsx';
import { Icon } from '../elements/Icon.tsx';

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

export function FooterBar({
  settings,
  status,
}: {
  settings: Settings;
  status?: TabStatus | undefined;
}) {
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
      <Button
        variant="ghost"
        onClick={copy}
        title="Copies version, settings and blocking counts only"
      >
        <Icon name={result === 'Copied' ? 'check' : 'copy'} size={13} />
        <span role="status">{result || 'Copy debug info'}</span>
      </Button>
      <span className="ta-version">v{manifest.version}</span>
    </footer>
  );
}
