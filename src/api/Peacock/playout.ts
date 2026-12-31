import { asRecord, isRecord } from '../../shared/record.ts';

function disableAdInsertion(
  config: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> | undefined {
  let updated: Record<string, unknown> | undefined;
  for (const key of keys) {
    const section = config[key];
    if (!isRecord(section)) continue;
    const addons = asRecord(section.addons);
    const insertion = asRecord(addons?.adInsertion);
    const disable =
      insertion && (insertion.enabled !== false || insertion.forceDisableAdInsertion !== true);
    if (!disable && section.requestSlePreroll !== true) continue;

    updated ??= { ...config };
    const next = { ...section };
    if (disable) {
      next.addons = {
        ...addons,
        adInsertion: { ...insertion, enabled: false, forceDisableAdInsertion: true },
      };
    }
    if (section.requestSlePreroll === true) next.requestSlePreroll = false;
    updated[key] = next;
  }
  return updated;
}

export function rewritePeacockBrowserConfig(parsed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(parsed)) return;
  let updated = disableAdInsertion(parsed, [
    'default',
    'VOD',
    'Live',
    'SingleLiveEvent',
    'Clip',
    'FER',
    'Advert',
  ]);
  if (Array.isArray(parsed.deviceMatchers)) {
    let matchers: unknown[] | undefined;
    for (const [index, matcher] of parsed.deviceMatchers.entries()) {
      if (!isRecord(matcher) || !isRecord(matcher.config)) continue;
      const config = disableAdInsertion(matcher.config, Object.keys(matcher.config));
      if (!config) continue;
      matchers ??= parsed.deviceMatchers.slice();
      matchers[index] = { ...matcher, config };
    }
    if (matchers) updated = { ...(updated ?? parsed), deviceMatchers: matchers };
  }
  return updated;
}

export function rewritePeacockPlayout(parsed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(parsed)) return;

  const adInstructions = asRecord(parsed.adInstructions);
  // CVSDK playoutResponseAdapter defaults vamMidrollEnabled to true unless explicitly "false".
  const needsRewrite = adInstructions
    ? adInstructions.dai_PreRollEnabled === 'true' || adInstructions.dai_MidRollEnabled !== 'false'
    : isRecord(asRecord(parsed.thirdParties)?.FREEWHEEL);
  if (!needsRewrite) return;

  return {
    ...parsed,
    adInstructions: {
      ...adInstructions,
      dai_MidRollEnabled: 'false',
      dai_PreRollEnabled: 'false',
    },
  };
}
