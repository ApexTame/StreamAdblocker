import { api } from './api.ts';

export type Theme = 'light' | 'dark';

const THEME_KEY = 'theme';
const DARK = '(prefers-color-scheme: dark)';

export function watchTheme(root: HTMLElement, onChange: (theme: Theme) => void): () => void {
  const media = matchMedia(DARK);
  let pending = true;
  const followBrowser = () => {
    if (!pending && !root.dataset.theme) onChange(media.matches ? 'dark' : 'light');
  };
  const apply = (theme: unknown) => {
    pending = false;
    if (theme === 'light' || theme === 'dark') {
      root.dataset.theme = theme;
      onChange(theme);
    } else {
      delete root.dataset.theme;
      followBrowser();
    }
  };
  const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && changes[THEME_KEY]) apply(changes[THEME_KEY].newValue);
  };
  api.storage.onChanged.addListener(changed);
  void api.storage.local
    .get(THEME_KEY)
    .catch(() => root.dataset)
    .then((stored) => {
      if (pending) apply(stored[THEME_KEY]);
    });
  media.addEventListener('change', followBrowser);
  return () => {
    pending = false;
    api.storage.onChanged.removeListener(changed);
    media.removeEventListener('change', followBrowser);
  };
}

/** Picking the theme of the browser follows it again, also when it changes later. */
export async function saveTheme(root: HTMLElement, theme: Theme): Promise<void> {
  const browserTheme = matchMedia(DARK).matches ? 'dark' : 'light';
  if (theme === browserTheme) {
    delete root.dataset.theme;
    await api.storage.local.remove(THEME_KEY);
  } else {
    root.dataset.theme = theme;
    await api.storage.local.set({ [THEME_KEY]: theme });
  }
}
