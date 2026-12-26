import { UNTIL_RESUMED } from '../../shared/pause.ts';
import { Icon } from '../elements/Icon.tsx';
import { Select } from '../elements/Select.tsx';
import { pauseMinutesLeft } from '../popup/pause.ts';

const CHOICES = [
  { value: 'off', label: 'Off' },
  { value: '5', label: '5 minutes' },
  { value: '10', label: '10 minutes' },
  { value: '20', label: '20 minutes' },
  { value: '30', label: '30 minutes' },
  { value: 'on', label: 'Until I turn it back on' },
] as const;

type Choice = (typeof CHOICES)[number]['value'];

interface PauseOptionProps {
  name: string;
  /** When blocking resumes, or 0 while the site is not paused. */
  until: number;
  available: boolean;
  busy: boolean;
  onPause: (until: number) => void;
}

function endOf(choice: Choice): number {
  if (choice === 'off') return 0;
  return choice === 'on' ? UNTIL_RESUMED : Date.now() + Number(choice) * 60_000;
}

function describe(until: number): { value?: Choice; text: string } {
  if (until === 0) return { value: 'off', text: 'Off' };
  if (until === UNTIL_RESUMED) return { value: 'on', text: 'Until I turn it back on' };
  return { text: `${pauseMinutesLeft(until)} min left` };
}

export function PauseOption({ name, until, available, busy, onPause }: PauseOptionProps) {
  const { value, text } = describe(until);
  const label = `Pause ${name}`;
  return (
    <div className="ta-option ta-pause" data-disabled={!available}>
      <Icon name="pause" size={18} />
      <span>{label}</span>
      <Select
        label={label}
        options={CHOICES}
        value={value}
        text={text}
        disabled={busy || !available}
        onChange={(choice) => onPause(endOf(choice))}
      />
    </div>
  );
}
