import type { PlatformInfo } from '../../shared/platforms.ts';
import type { TabStatus } from '../../shared/types.ts';
import { Button } from '../elements/Button.tsx';
import { Icon } from '../elements/Icon.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';

interface PlatformHeaderProps {
  platform: PlatformInfo;
  paused?: boolean;
  status?: TabStatus | undefined;
  onBack: () => void;
}

export function PlatformHeader({ platform, paused, status, onBack }: PlatformHeaderProps) {
  const pill = status?.adPlaying
    ? { tone: 'alert', label: 'Ad playing' }
    : paused
      ? { tone: 'paused', label: 'Paused' }
      : undefined;

  return (
    <header className="ta-header">
      <div className="ta-header-left">
        <Button variant="icon" aria-label="Back to platforms" onClick={onBack}>
          <Icon name="back" size={15} />
        </Button>
        <div className="ta-header-title">
          <PlatformIcon id={platform.id} active size={18} />
          <h1>{platform.name}</h1>
        </div>
      </div>
      {pill && (
        <span className="ta-status-pill" data-tone={pill.tone} role="status">
          {pill.label}
        </span>
      )}
    </header>
  );
}
