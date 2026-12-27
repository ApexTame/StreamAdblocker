import type { ReactNode } from 'react';
import { formatDuration, formatStatCount } from '../../shared/format.ts';
import type { PlatformInfo } from '../../shared/platforms.ts';
import type { AdCounts } from '../../shared/types.ts';
import { Icon } from '../elements/Icon.tsx';
import { Switch } from '../elements/Switch.tsx';
import type { PlatformOption } from '../popup/options.ts';

interface PlatformOptionsProps {
  platform: PlatformInfo;
  enabled: boolean;
  blocked: number;
  savedSec?: number;
  /** What each switch blocked on the current tab. */
  counts?: AdCounts | undefined;
  options: PlatformOption[];
  busy: boolean;
  children?: ReactNode;
  onToggle: (enabled: boolean) => void;
  onToggleOption: (option: PlatformOption, on: boolean) => void;
}

export function PlatformOptions({
  platform,
  enabled,
  blocked,
  savedSec = 0,
  counts = {},
  options,
  busy,
  children,
  onToggle,
  onToggleOption,
}: PlatformOptionsProps) {
  const savedText = formatDuration(savedSec);

  return (
    <div className="ta-options" role="group" aria-label={`${platform.name} options`}>
      <label className="ta-option" data-main>
        <span>{platform.name}</span>
        <span
          className="ta-option-count"
          title={savedText ? 'Blocked ads and time saved from known ad durations' : undefined}
        >
          {blocked > 0 && `${formatStatCount(blocked)} blocked`}
          {blocked > 0 && savedText && ' · '}
          {savedText && `${savedText} saved`}
        </span>
        <Switch
          id={`platform-${platform.id}`}
          checked={enabled}
          disabled={busy}
          label={`Block ads on ${platform.name}`}
          onChange={onToggle}
        />
      </label>

      {options.map((option) => {
        const disabled = !enabled || option.disabled === true;
        const count = (option.checked && option.kind && counts[option.kind]) || 0;
        return (
          <label key={option.id} className="ta-option" data-disabled={disabled}>
            <Icon name={option.icon} size={18} />
            <span>{option.label}</span>
            {count > 0 && (
              <span className="ta-option-count" title="Blocked on this tab">
                {formatStatCount(count)}
              </span>
            )}
            <Switch
              id={option.id}
              checked={option.checked}
              disabled={busy || disabled}
              onChange={(on) => onToggleOption(option, on)}
            />
          </label>
        );
      })}

      {children}
    </div>
  );
}
