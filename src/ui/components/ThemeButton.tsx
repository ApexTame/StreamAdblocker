import { useEffect, useState } from 'react';
import { saveTheme, watchTheme, type Theme } from '../../shared/theme.ts';
import { Button } from '../elements/Button.tsx';
import { Icon } from '../elements/Icon.tsx';

export function ThemeButton() {
  const [theme, setTheme] = useState<Theme>();
  useEffect(() => watchTheme(document.body, setTheme), []);
  const next = theme === 'dark' ? 'light' : 'dark';
  const label = theme ? `Use ${next} theme` : 'Loading theme';

  return (
    <Button
      variant="icon"
      disabled={!theme}
      aria-label={label}
      title={label}
      onClick={() => {
        // The choice still applies to this popup if the extension reloads during the write.
        void saveTheme(document.body, next).catch(() => {});
        setTheme(next);
      }}
    >
      <Icon name={next} size={17} />
    </Button>
  );
}
