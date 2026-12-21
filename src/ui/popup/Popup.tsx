import { useState } from 'react';
import type { PlatformId } from '../../shared/platforms.ts';
import { usePopupState } from './usePopupState.ts';
import { ChangelogView } from './views/ChangelogView.tsx';
import { KickView } from './views/KickView.tsx';
import { PeacockView } from './views/PeacockView.tsx';
import { PlatformsHome } from './views/PlatformsHome.tsx';
import { TwitchView } from './views/TwitchView.tsx';
import { YouTubeView } from './views/YouTubeView.tsx';

export function Popup() {
  const {
    settings,
    tab,
    totals,
    busy,
    error,
    changedPlatform,
    update,
    updateKick,
    updatePeacock,
    updateYouTube,
    togglePlatform,
    reload,
  } = usePopupState();
  const [selectedView, setSelectedView] = useState<PlatformId | 'changelog'>();

  if (!settings) {
    return (
      <main className="ta-loading" role="status">
        {error || 'Loading…'}
      </main>
    );
  }

  if (selectedView === 'changelog') {
    return <ChangelogView onBack={() => setSelectedView(undefined)} />;
  }

  const activePlatform =
    selectedView && settings.platforms[selectedView] ? selectedView : undefined;

  if (activePlatform === 'twitch') {
    return (
      <TwitchView
        settings={settings}
        tab={tab?.platform === 'twitch' ? tab : undefined}
        totalBlocked={totals.twitch}
        busy={busy}
        error={error}
        changed={changedPlatform === 'twitch'}
        onUpdate={update}
        onReload={reload}
        onBack={() => setSelectedView(undefined)}
      />
    );
  }

  if (activePlatform === 'kick') {
    return (
      <KickView
        settings={settings}
        tab={tab?.platform === 'kick' ? tab : undefined}
        totalBlocked={totals.kick}
        busy={busy}
        error={error}
        changed={changedPlatform === 'kick'}
        onUpdateKick={updateKick}
        onReload={reload}
        onBack={() => setSelectedView(undefined)}
      />
    );
  }

  if (activePlatform === 'peacock') {
    return (
      <PeacockView
        settings={settings}
        tab={tab?.platform === 'peacock' ? tab : undefined}
        totalBlocked={totals.peacock}
        busy={busy}
        error={error}
        changed={changedPlatform === 'peacock'}
        onUpdatePeacock={updatePeacock}
        onReload={reload}
        onBack={() => setSelectedView(undefined)}
      />
    );
  }

  if (activePlatform === 'youtube') {
    return (
      <YouTubeView
        settings={settings}
        tab={tab?.platform === 'youtube' ? tab : undefined}
        totalBlocked={totals.youtube}
        busy={busy}
        error={error}
        changed={changedPlatform === 'youtube'}
        onUpdateYouTube={updateYouTube}
        onReload={reload}
        onBack={() => setSelectedView(undefined)}
      />
    );
  }

  return (
    <PlatformsHome
      settings={settings}
      totals={totals}
      tab={tab}
      canReload={Boolean(changedPlatform && tab?.platform === changedPlatform)}
      changedPlatform={changedPlatform}
      busy={busy}
      error={error}
      onTogglePlatform={(id, enabled) => void togglePlatform(id, enabled)}
      onOpenPlatform={(id) => {
        if (settings.platforms[id]) setSelectedView(id);
      }}
      onOpenChangelog={() => setSelectedView('changelog')}
      onReload={reload}
    />
  );
}
