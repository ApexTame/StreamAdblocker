import { api } from './api.ts';

export type Theme = 'light' | 'dark';

const THEME_KEY = 'theme';

/** Without a saved theme, the styles follow the browser. */
export async function applyTheme(root: HTMLElement): Promise<void> {
  try {
    const { [THEME_KEY]: theme } = await api.storage.local.get(THEME_KEY);
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  } catch {
    // Ignore when extension context reloads.
  }
}

const browserTheme = (): Theme =>
  matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

export function currentTheme(root: HTMLElement): Theme {
  const { theme } = root.dataset;
  return theme === 'light' || theme === 'dark' ? theme : browserTheme();
}

/** Picking the theme of the browser follows it again, also when it changes later. */
export async function saveTheme(root: HTMLElement, theme: Theme): Promise<void> {
  if (theme === browserTheme()) {
    delete root.dataset.theme;
    await api.storage.local.remove(THEME_KEY);
  } else {
    root.dataset.theme = theme;
    await api.storage.local.set({ [THEME_KEY]: theme });
  }
}
