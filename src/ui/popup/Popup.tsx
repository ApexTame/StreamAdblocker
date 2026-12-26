import { useState } from 'react';
import type { PlatformId } from '../../shared/platforms.ts';
import { usePopupState } from './usePopupState.ts';
import { ChangelogView } from './views/ChangelogView.tsx';
import { HomeView } from './views/HomeView.tsx';

export function Popup() {
  const { settings, target, totals, busy, error, changed, save, reload } = usePopupState();
  const [view, setView] = useState<'home' | 'changelog' | 'returned'>('home');
  const [picked, setPicked] = useState<PlatformId>();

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
      target={target}
      picked={picked}
      onSelect={setPicked}
      changed={changed}
      busy={busy}
      error={error}
      returning={view === 'returned'}
      onSave={save}
      onOpenChangelog={() => setView('changelog')}
      onReload={reload}
    />
  );
}
