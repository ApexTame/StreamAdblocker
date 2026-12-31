import { isRecord } from './record.ts';

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function createWhitelistUpdate() {
  let revision = 0;
  let listRevision = 0;
  return (whitelist: readonly string[], includeList: boolean) => {
    revision++;
    if (includeList || !listRevision) {
      listRevision = revision;
      return { revision, whitelist };
    }
    return { revision, reuseWhitelist: listRevision };
  };
}

export function createPageSettingsReader<Key extends string>(
  request: object,
  isEntry: (value: unknown) => value is string,
  ...controls: Key[]
) {
  type Settings = Record<Key | 'paused', boolean> & { whitelist?: string[] };
  let revision = 0;
  let listRevision = 0;
  let recovering = false;

  function requestFull(): void {
    window.postMessage(request, location.origin);
  }

  function recover(retry = false): undefined {
    // Retry on later controls if a reply was lost, but never loop on malformed replies.
    if (!recovering || retry) requestFull();
    recovering = true;
  }

  function read(value: unknown): Settings | undefined {
    if (value === undefined) return;
    if (!isRecord(value)) return recover();
    const { revision: next, whitelist, reuseWhitelist } = value;
    if (!isRevision(next)) return recover();
    if (next <= revision) return;
    if (
      typeof value.paused !== 'boolean' ||
      controls.some((key) => typeof value[key] !== 'boolean')
    )
      return recover();

    // Only an uninterrupted sequence following the exact full list can reuse the page's Set.
    if (Object.hasOwn(value, 'whitelist')) {
      if (Object.hasOwn(value, 'reuseWhitelist') || !Array.isArray(whitelist)) return recover();
      for (const entry of whitelist) if (!isEntry(entry)) return recover();
      listRevision = next;
      recovering = false;
    } else if (
      recovering ||
      !listRevision ||
      reuseWhitelist !== listRevision ||
      next !== revision + 1
    ) {
      return recover(isRevision(reuseWhitelist));
    }
    revision = next;
    return value as Settings;
  }

  return { read, requestFull };
}
