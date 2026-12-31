import { resolve } from 'node:path';

export const browserTargets = ['chromium', 'firefox'] as const;

export type BrowserTarget = (typeof browserTargets)[number];

export const r = (...paths: string[]): string => resolve(import.meta.dirname, ...paths);

export function getOutDir(target: BrowserTarget): string {
  return r('dist', target === 'firefox' ? 'firefox-mv3' : 'chrome-mv3');
}
