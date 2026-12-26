import { asRecord, isRecord } from '../../shared/record.ts';

function parsePayload(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function disableAdInsertionNode(target: Record<string, unknown>): boolean {
  let modified = false;
  if (isRecord(target.addons) && isRecord(target.addons.adInsertion)) {
    const adInsertion = target.addons.adInsertion;
    if (adInsertion.enabled !== false) {
      adInsertion.enabled = false;
      modified = true;
    }
    if (adInsertion.forceDisableAdInsertion !== true) {
      adInsertion.forceDisableAdInsertion = true;
      modified = true;
    }
  }
  if (target.requestSlePreroll === true) {
    target.requestSlePreroll = false;
    modified = true;
  }
  return modified;
}

export function rewritePeacockBrowserConfig(text: string): { text: string; modified: boolean } {
  const parsed = parsePayload(text);
  if (!parsed) return { text, modified: false };

  let modified = false;
  for (const key of ['default', 'VOD', 'Live', 'SingleLiveEvent', 'Clip', 'FER', 'Advert']) {
    const section = parsed[key];
    if (isRecord(section) && disableAdInsertionNode(section)) {
      modified = true;
    }
  }

  if (Array.isArray(parsed.deviceMatchers)) {
    for (const matcher of parsed.deviceMatchers) {
      if (!isRecord(matcher) || !isRecord(matcher.config)) continue;
      for (const value of Object.values(matcher.config)) {
        if (isRecord(value) && disableAdInsertionNode(value)) {
          modified = true;
        }
      }
    }
  }

  return modified ? { text: JSON.stringify(parsed), modified: true } : { text, modified: false };
}

export function rewritePeacockPlayout(text: string): { text: string; blocked: boolean } {
  const parsed = parsePayload(text);
  if (!parsed) return { text, blocked: false };

  const adInstructions = asRecord(parsed.adInstructions);
  // CVSDK playoutResponseAdapter defaults vamMidrollEnabled to true unless explicitly "false".
  const needsRewrite = adInstructions
    ? adInstructions.dai_PreRollEnabled === 'true' || adInstructions.dai_MidRollEnabled !== 'false'
    : isRecord(asRecord(parsed.thirdParties)?.FREEWHEEL);
  if (!needsRewrite) return { text, blocked: false };

  parsed.adInstructions = {
    ...adInstructions,
    dai_MidRollEnabled: 'false',
    dai_PreRollEnabled: 'false',
  };

  return { text: JSON.stringify(parsed), blocked: true };
}
