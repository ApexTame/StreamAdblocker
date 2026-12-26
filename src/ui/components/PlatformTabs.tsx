import { PLATFORMS, type PlatformId } from '../../shared/platforms.ts';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';

interface PlatformTabsProps {
  isOn: (id: PlatformId) => boolean;
  selected: PlatformId;
  onSelect: (id: PlatformId) => void;
}

export function PlatformTabs({ isOn, selected, onSelect }: PlatformTabsProps) {
  return (
    <div className="ta-tabs" role="group" aria-label="Platforms">
      {PLATFORMS.map(({ id, name }) => (
        <button
          key={id}
          type="button"
          aria-label={name}
          title={name}
          aria-pressed={id === selected}
          data-enabled={isOn(id)}
          onClick={() => onSelect(id)}
        >
          <PlatformIcon id={id} />
        </button>
      ))}
    </div>
  );
}
