import { useState } from 'react';
import { currentTheme, saveTheme } from '../../shared/theme.ts';
import { Button } from '../elements/Button.tsx';
import { Icon } from '../elements/Icon.tsx';

export function ThemeButton() {
  const [theme, setTheme] = useState(() => currentTheme(document.body));
  const next = theme === 'dark' ? 'light' : 'dark';
  const label = `Use ${next} theme`;

  return (
    <Button
      variant="icon"
      aria-label={label}
      title={label}
      onClick={() => {
        void saveTheme(document.body, next);
        setTheme(next);
      }}
    >
      <Icon name={next} size={17} />
    </Button>
  );
}
