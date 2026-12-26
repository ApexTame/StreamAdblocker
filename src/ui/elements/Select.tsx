import { useId, useState, type KeyboardEvent } from 'react';
import { Icon } from './Icon.tsx';

interface SelectOption<Value extends string> {
  value: Value;
  label: string;
}

interface SelectProps<Value extends string> {
  label: string;
  options: readonly SelectOption<Value>[];
  /** Missing while the current state is none of the options. */
  value?: Value | undefined;
  /** What the closed box shows. */
  text: string;
  disabled?: boolean | undefined;
  onChange: (value: Value) => void;
}

export function Select<Value extends string>({
  label,
  options,
  value,
  text,
  disabled,
  onChange,
}: SelectProps<Value>) {
  const id = useId();
  const [active, setActive] = useState<number>();
  const open = active !== undefined && !disabled;
  const last = options.length - 1;

  const show = () =>
    setActive(
      Math.max(
        0,
        options.findIndex((option) => option.value === value),
      ),
    );
  const hide = () => setActive(undefined);

  function choose(index: number) {
    hide();
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
  }

  function handleKey(event: KeyboardEvent) {
    const { key } = event;
    if (!open) {
      if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
      show();
    } else if (key === 'ArrowDown') setActive(Math.min(last, active + 1));
    else if (key === 'ArrowUp') setActive(Math.max(0, active - 1));
    else if (key === 'Home') setActive(0);
    else if (key === 'End') setActive(last);
    else if (key === 'Enter' || key === ' ') choose(active);
    else if (key === 'Escape') hide();
    else return;
    // Escape would close the whole popup, and Enter or Space would press the button again.
    event.preventDefault();
  }

  return (
    <div className="ta-select">
      <button
        type="button"
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        disabled={disabled}
        onClick={open ? hide : show}
        onKeyDown={handleKey}
        onBlur={hide}
      >
        <span>{text}</span>
        <Icon name="expand" size={14} />
      </button>
      {open && (
        // Focus stays on the button, because losing it closes the list.
        <ul id={id} role="listbox" aria-label={label} onMouseDown={(e) => e.preventDefault()}>
          {options.map((option, index) => (
            <li
              key={option.value}
              id={`${id}-${index}`}
              role="option"
              aria-selected={option.value === value}
              data-active={index === active}
              onMouseMove={() => setActive(index)}
              onClick={() => choose(index)}
            >
              <span>{option.label}</span>
              {option.value === value && <Icon name="selected" size={14} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
