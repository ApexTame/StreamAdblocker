import { playoutKindFromSessionType, type PeacockHookContext } from './types.ts';

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return (typeof value === 'object' || typeof value === 'function') && value !== null;
}

const HOOKED_MARK = '__peacockAdblockerHooked';

function patchPropositionExtensions(ext: unknown, ctx: PeacockHookContext): void {
  if (!isRecord(ext)) return;
  const existing = isRecord(ext.adsDisabled) ? ext.adsDisabled : {};
  const previousBrowser =
    typeof existing.Browser === 'function'
      ? (existing.Browser as (sessionItem: unknown) => boolean)
      : undefined;

  if ((existing.Browser as AnyRecord | undefined)?.[HOOKED_MARK] === true) return;

  const browserCheck = (sessionItem: unknown): boolean => {
    const config = ctx.getConfig();
    const item = isRecord(sessionItem) ? sessionItem : undefined;
    const kind = playoutKindFromSessionType(item?.type);
    if (kind && config[kind]) {
      ctx.onBlocked({ source: kind });
      return true;
    }
    return previousBrowser ? previousBrowser(sessionItem) : false;
  };
  (browserCheck as unknown as AnyRecord)[HOOKED_MARK] = true;

  ext.adsDisabled = {
    ...existing,
    Browser: browserCheck,
  };
}

function disableSessionAdInsertion(
  sessionItem: unknown,
  ctx: PeacockHookContext,
  active = false,
): void {
  if (!isRecord(sessionItem)) return;
  const kind = playoutKindFromSessionType(sessionItem.type);
  if (active) {
    if (kind) ctx.session = { href: globalThis.location?.href ?? '', kind };
    else delete ctx.session;
  }
  if (!kind || !ctx.getConfig()[kind]) return;
  const current = isRecord(sessionItem.adInsertion) ? sessionItem.adInsertion : {};
  sessionItem.adInsertion = { ...current, disabled: true };
}

function patchInitOptions(options: unknown, ctx: PeacockHookContext): void {
  const config = ctx.getConfig();
  // Only disable the global adInsertion addon at init time when both VOD and Live are blocked;
  // per-session adsDisabled.Browser handles selective VOD-only or Live-only blocking dynamically.
  if (!config.vod || !config.live) return;
  if (!isRecord(options) || !isRecord(options.sdkConfig)) return;
  const addons = isRecord(options.sdkConfig.addons) ? options.sdkConfig.addons : undefined;
  if (!addons || !isRecord(addons.adInsertion)) return;
  addons.adInsertion.enabled = false;
  addons.adInsertion.forceDisableAdInsertion = true;
}

function wrapMethod(
  target: AnyRecord,
  name: string,
  wrapper: (
    original: (...args: unknown[]) => unknown,
    thisArg: unknown,
    args: unknown[],
  ) => unknown,
): void {
  const original = target[name];
  if (typeof original !== 'function') return;
  if ((original as unknown as AnyRecord)[HOOKED_MARK] === true) return;

  const wrapped = function (this: unknown, ...args: unknown[]) {
    return wrapper(original as (...a: unknown[]) => unknown, this, args);
  };
  (wrapped as unknown as AnyRecord)[HOOKED_MARK] = true;
  try {
    target[name] = wrapped;
  } catch {
    // Ignore non-writable properties.
  }
}

export function patchPeacockCvsdk(cvsdk: unknown, ctx: PeacockHookContext): void {
  if (!isRecord(cvsdk)) return;
  const sdk = cvsdk.CoreVideoSdk;
  if (!isRecord(sdk)) return;

  patchPropositionExtensions(sdk.propositionExtensions, ctx);
  const proto = Object.getPrototypeOf(sdk) as AnyRecord | null;
  if (proto && isRecord(proto)) {
    wrapMethod(proto, 'registerPropositionExtensions', (original, thisArg, args) => {
      patchPropositionExtensions(args[0], ctx);
      return original.apply(thisArg, args);
    });
  }

  wrapMethod(sdk, 'initialise', (original, thisArg, args) => {
    patchInitOptions(args[0], ctx);
    const result = original.apply(thisArg, args);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      return (result as Promise<unknown>).then((value) => {
        patchPropositionExtensions(sdk.propositionExtensions, ctx);
        return value;
      });
    }
    patchPropositionExtensions(sdk.propositionExtensions, ctx);
    return result;
  });

  wrapMethod(sdk, 'reInitialise', (original, thisArg, args) => {
    patchInitOptions(args[0], ctx);
    return original.apply(thisArg, args);
  });

  wrapMethod(sdk, 'prefetch', (original, thisArg, args) => {
    disableSessionAdInsertion(args[0], ctx);
    return original.apply(thisArg, args);
  });

  wrapMethod(sdk, 'getPlayerController', (original, thisArg, args) => {
    const controller = original.apply(thisArg, args);
    if (isRecord(controller)) {
      for (const method of ['load', 'play', 'initialise']) {
        wrapMethod(controller, method, (origMethod, ctrlThis, ctrlArgs) => {
          disableSessionAdInsertion(ctrlArgs[0], ctx, true);
          return origMethod.apply(ctrlThis, ctrlArgs);
        });
      }
    }
    return controller;
  });
}

export function installPeacockCvsdkHook(ctx: PeacockHookContext): void {
  const win = window as unknown as AnyRecord;

  if (win.CVSDK) {
    patchPeacockCvsdk(win.CVSDK, ctx);
  }

  let currentCvsdk: unknown = win.CVSDK;
  try {
    Object.defineProperty(win, 'CVSDK', {
      configurable: true,
      enumerable: true,
      get: () => currentCvsdk,
      set: (value: unknown) => {
        currentCvsdk = value;
        patchPeacockCvsdk(value, ctx);
      },
    });
  } catch {
    // Property may already be non-configurable in some environments.
  }

  const wrapLoadCvsdk = (loader: unknown): unknown => {
    if (typeof loader !== 'function') return loader;
    if ((loader as unknown as AnyRecord)[HOOKED_MARK] === true) return loader;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const result = (loader as (...a: unknown[]) => unknown).apply(this, args);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        return (result as Promise<unknown>).then((mod) => {
          patchPeacockCvsdk(mod, ctx);
          return mod;
        });
      }
      patchPeacockCvsdk(result, ctx);
      return result;
    };
    (wrapped as unknown as AnyRecord)[HOOKED_MARK] = true;
    return wrapped;
  };

  let currentLoader: unknown = wrapLoadCvsdk(win.loadCvsdk);
  try {
    Object.defineProperty(win, 'loadCvsdk', {
      configurable: true,
      enumerable: true,
      get: () => currentLoader,
      set: (value: unknown) => {
        currentLoader = wrapLoadCvsdk(value);
      },
    });
  } catch {
    if (typeof win.loadCvsdk === 'function') {
      win.loadCvsdk = wrapLoadCvsdk(win.loadCvsdk);
    }
  }
}
