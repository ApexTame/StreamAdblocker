import { asRecord } from './record.ts';

export function readPageCache(key: string): Record<string, unknown> | undefined {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? asRecord(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps settings for the next page load, which starts before the extension can answer. */
export function savePageCache(key: string, value: unknown): void {
  try {
    const next = JSON.stringify(value);
    if (window.localStorage.getItem(key) !== next) window.localStorage.setItem(key, next);
  } catch {
    // Without storage, the next load starts with the defaults instead.
  }
}
