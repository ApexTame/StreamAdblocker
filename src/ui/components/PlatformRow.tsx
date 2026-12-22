import { formatStatCount } from '../../shared/format.ts';
import type { PlatformInfo } from '../../shared/platforms.ts';
import { Icon } from '../elements/Icon.tsx';
import { PlatformIcon } from '../elements/PlatformIcon.tsx';
import { Switch } from '../elements/Switch.tsx';
import type { PlatformOption } from '../popup/options.ts';
import { BlockingBadge } from './BlockingBadge.tsx';

interface PlatformRowProps {
  platform: PlatformInfo;
  enabled: boolean;
  open: boolean;
  blocked: number;
  options: PlatformOption[];
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onToggleOpen: () => void;
  onToggleOption: (option: PlatformOption, on: boolean) => void;
}

export function PlatformRow({
  platform,
  enabled,
  open,
  blocked,
  options,
  busy,
  onToggle,
  onToggleOpen,
  onToggleOption,
}: PlatformRowProps) {
  const optionsId = `options-${platform.id}`;

  return (
    <div className="ta-platform" data-enabled={enabled} data-open={open}>
      <div className="ta-platform-row">
        <button
          type="button"
          className="ta-platform-open"
          disabled={!enabled}
          aria-expanded={open}
          aria-controls={open ? optionsId : undefined}
          onClick={onToggleOpen}
        >
          <PlatformIcon id={platform.id} active={enabled} size={20} />
          <span className="ta-platform-name">{platform.name}</span>
          <span className="ta-platform-count">
            {!enabled ? 'Off' : blocked > 0 ? `${formatStatCount(blocked)} blocked` : ''}
          </span>
          {enabled && <Icon name="chevron" size={14} />}
        </button>
        <label className="ta-platform-control">
          <Switch
            id={`platform-${platform.id}`}
            checked={enabled}
            disabled={busy}
            label={`Block ads on ${platform.name}`}
            onChange={onToggle}
          />
        </label>
      </div>

      {open && (
        <div
          className="ta-options"
          id={optionsId}
          role="group"
          aria-label={`${platform.name} options`}
        >
          {options.map((option) => (
            <label key={option.id} className="ta-option" data-disabled={option.disabled}>
              <span className="ta-option-icon">
                <Icon name={option.icon} />
              </span>
              <span>{option.label}</span>
              {option.notice && (
                <span className="ta-option-sample" aria-hidden="true">
                  <BlockingBadge seconds={12} />
                </span>
              )}
              <Switch
                id={option.id}
                checked={option.checked}
                disabled={busy || option.disabled}
                onChange={(on) => onToggleOption(option, on)}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
