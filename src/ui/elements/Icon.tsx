import {
  Bell,
  ChevronDown,
  ChevronLeft,
  CirclePlay,
  CircleStop,
  Clapperboard,
  Film,
  LayoutGrid,
  PanelTop,
  Radio,
} from 'lucide-react';

const icons = {
  back: ChevronLeft,
  banner: PanelTop,
  chevron: ChevronDown,
  endStream: CircleStop,
  feed: LayoutGrid,
  live: Radio,
  movies: Clapperboard,
  notice: Bell,
  video: CirclePlay,
  vod: Film,
} as const;

export type IconName = keyof typeof icons;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const Glyph = icons[name];
  return <Glyph aria-hidden="true" size={size} strokeWidth={2} />;
}
