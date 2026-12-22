import { useState } from 'react';
import { usePopupState } from './usePopupState.ts';
import { ChangelogView } from './views/ChangelogView.tsx';
import { HomeView } from './views/HomeView.tsx';

export function Popup() {
  const { settings, tab, totals, busy, error, changedPlatform, save, reload } = usePopupState();
  const [view, setView] = useState<'home' | 'changelog' | 'returned'>('home');

  if (!settings || !totals) {
    return (
      <main className="ta-loading" role="status">
        <span>{error || 'Loading…'}</span>
      </main>
    );
  }

  if (view === 'changelog') return <ChangelogView onBack={() => setView('returned')} />;

  return (
    <HomeView
      settings={settings}
      totals={totals}
      tab={tab}
      changedPlatform={changedPlatform}
      busy={busy}
      error={error}
      returning={view === 'returned'}
      onSave={(next, reloadTarget) => void save(next, reloadTarget)}
      onOpenChangelog={() => setView('changelog')}
      onReload={() => void reload()}
    />
  );
}
