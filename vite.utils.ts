import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const browserTargets = ['chromium', 'firefox'] as const;

export type BrowserTarget = (typeof browserTargets)[number];

const rootDirectory = fileURLToPath(new URL('.', import.meta.url));

export const r = (...paths: string[]): string => resolve(rootDirectory, ...paths);

export function getOutDir(target: BrowserTarget): string {
  return r('dist', target === 'firefox' ? 'firefox-mv3' : 'chrome-mv3');
}
