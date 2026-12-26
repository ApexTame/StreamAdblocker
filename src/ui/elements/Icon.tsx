import {
  Bell,
  Check,
  ChevronDown,
  ChevronLeft,
  CirclePause,
  CirclePlay,
  CircleStop,
  Clapperboard,
  Film,
  LayoutGrid,
  Moon,
  PanelTop,
  Power,
  Radio,
  Star,
  Sun,
} from 'lucide-react';

const icons = {
  back: ChevronLeft,
  banner: PanelTop,
  dark: Moon,
  endStream: CircleStop,
  expand: ChevronDown,
  feed: LayoutGrid,
  light: Sun,
  live: Radio,
  movies: Clapperboard,
  notice: Bell,
  pause: CirclePause,
  power: Power,
  selected: Check,
  subscribed: Star,
  video: CirclePlay,
  vod: Film,
} as const;

export type IconName = keyof typeof icons;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" size={size} strokeWidth={2} />;
}
