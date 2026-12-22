import type { PlatformId } from '../../shared/platforms.ts';

interface PlatformIconProps {
  id: PlatformId;
  active?: boolean;
  size?: number;
}

const MUTED = '#7c7c88';

const PEACOCK_PETALS: readonly { cx: number; cy: number; angle: number; color: string }[] = [
  { cx: 5.5, cy: 14.5, angle: -65, color: '#facc15' },
  { cx: 7.4, cy: 10.2, angle: -38, color: '#fb923c' },
  { cx: 10.5, cy: 7.6, angle: -13, color: '#f43f5e' },
  { cx: 13.5, cy: 7.6, angle: 13, color: '#a855f7' },
  { cx: 16.6, cy: 10.2, angle: 38, color: '#38bdf8' },
  { cx: 18.5, cy: 14.5, angle: 65, color: '#22c55e' },
];

export function PlatformIcon({ id, active = true, size = 22 }: PlatformIconProps) {
  if (id === 'twitch') {
    const fill = active ? '#9146ff' : MUTED;
    return (
      <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M4.2 2L2 5.9V20h5.2v2.8L10 20h3.6l6.4-6.4V2H4.2zm14.1 10.7L15.5 15.5h-4.4l-2.8 2.8v-2.8H4.6V3.8h13.7v8.9z"
          fill={fill}
        />
        <path d="M15.4 6.7h-1.8v5h1.8v-5zm-4.5 0H9.1v5h1.8v-5z" fill={fill} />
      </svg>
    );
  }

  if (id === 'kick') {
    const fill = active ? '#53fc18' : MUTED;
    return (
      <svg aria-hidden="true" width={size} height={size} viewBox="-3 -3 30 30" fill="none">
        <path
          d="M1.333 0h8v5.333H12V2.667h2.667V0h8v8H20v2.667h-2.667v2.666H20V16h2.667v8h-8v-2.667H12v-2.666H9.333V24h-8z"
          fill={fill}
        />
      </svg>
    );
  }

  if (id === 'youtube') {
    const fill = active ? '#ff0033' : MUTED;
    return (
      <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none">
        <path
          d="M21.6 7.2a2.7 2.7 0 0 0-1.9-1.9C18 4.8 12 4.8 12 4.8s-6 0-7.7.5a2.7 2.7 0 0 0-1.9 1.9C2 8.9 2 12 2 12s0 3.1.4 4.8a2.7 2.7 0 0 0 1.9 1.9c1.7.5 7.7.5 7.7.5s6 0 7.7-.5a2.7 2.7 0 0 0 1.9-1.9c.4-1.7.4-4.8.4-4.8s0-3.1-.4-4.8z"
          fill={fill}
        />
        <path d="M10 15.1V8.9l5.3 3.1L10 15.1z" fill="#09090b" />
      </svg>
    );
  }

  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="2 0.8 20 20" fill="none">
      {PEACOCK_PETALS.map((petal) => (
        <ellipse
          key={petal.angle}
          cx={petal.cx}
          cy={petal.cy}
          rx={1.8}
          ry={3.4}
          transform={`rotate(${petal.angle} ${petal.cx} ${petal.cy})`}
          fill={active ? petal.color : MUTED}
        />
      ))}
    </svg>
  );
}
