import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyPeacockAdUrl,
  classifyPeacockPlayoutUrl,
  isPeacockBrowserConfigUrl,
} from '../src/api/Peacock/endpoints.ts';
import { rewritePeacockBrowserConfig, rewritePeacockPlayout } from '../src/api/Peacock/playout.ts';
import {
  isPeacockUrl,
  isTrustedPeacockAvatarUrl,
  peacockAssetFromUrl,
} from '../src/platforms/Peacock/channel.ts';
import { patchPeacockCvsdk } from '../src/platforms/Peacock/playback/cvsdkHook.ts';
import type {
  PeacockBlockEvent,
  PeacockRuntimeConfig,
} from '../src/platforms/Peacock/playback/types.ts';

test('Peacock endpoint classifiers match OVP playouts, browser-config, and ad servers precisely', () => {
  assert.equal(
    isPeacockBrowserConfigUrl(
      'https://pconfig-prd.cdn.peacocktv.com/js/20.0.2-4/peacock/browser/browser-config.json',
    ),
    true,
  );
  assert.equal(
    isPeacockBrowserConfigUrl('https://example.com/peacock/browser/browser-config.json'),
    false,
  );

  assert.equal(
    classifyPeacockPlayoutUrl('https://play.ovp.peacocktv.com/video/playouts/vod'),
    'vod',
  );
  assert.equal(
    classifyPeacockPlayoutUrl('https://play.ovp.peacocktv.com/video/playouts/live'),
    'live',
  );
  assert.equal(
    classifyPeacockPlayoutUrl('https://play.ovp.peacocktv.com/video/playouts/event'),
    'live',
  );
  // Preview trailers are never rewritten.
  assert.equal(
    classifyPeacockPlayoutUrl('https://ovp.peacocktv.com/play-preview/playouts/vod'),
    undefined,
  );

  assert.equal(
    classifyPeacockAdUrl('https://video-ads-module.ad-tech.nbcuni.com/v1/freewheel-params?a=1'),
    'vam',
  );
  assert.equal(
    classifyPeacockAdUrl('https://mt.ssai.peacocktv.com/v1/dash/session'),
    'mediatailor',
  );
  assert.equal(
    classifyPeacockAdUrl(
      'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/dai/pub/global/master_cmaf.mpd',
    ),
    'mediatailor',
  );
  assert.equal(classifyPeacockAdUrl('https://29773.v.fwmrm.net/ad/g/1?nw=169843'), 'freewheel');
  // Clean origin CMAF stream must never be classified as an ad URL.
  assert.equal(
    classifyPeacockAdUrl(
      'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/pub/global/984/master_cmaf.mpd',
    ),
    undefined,
  );
});

test('rewritePeacockBrowserConfig disables adInsertion and SLE preroll without breaking player config', () => {
  const input = JSON.stringify({
    default: {
      defaultPlayer: 'Tape',
      requestSlePreroll: true,
      addons: {
        adInsertion: {
          enabled: true,
          vac: { type: 'VAM' },
          multiPlayerCsai: { type: 'VMAP' },
          mediaTailor: {},
        },
        heartbeat: { enabled: true },
      },
    },
    deviceMatchers: [
      {
        readableIdentifier: 'Safari Ad Policy Config',
        config: {
          default: {
            addons: {
              adInsertion: {
                enabled: true,
                adPolicyConfig: { alwaysForcePrerolls: true },
              },
            },
          },
        },
      },
    ],
  });

  const rewritten = rewritePeacockBrowserConfig(input);
  assert.equal(rewritten.modified, true);
  const parsed = JSON.parse(rewritten.text);
  assert.equal(parsed.default.defaultPlayer, 'Tape');
  assert.equal(parsed.default.requestSlePreroll, false);
  assert.equal(parsed.default.addons.adInsertion.enabled, false);
  assert.equal(parsed.default.addons.adInsertion.forceDisableAdInsertion, true);
  assert.equal(parsed.default.addons.heartbeat.enabled, true);
  assert.equal(parsed.deviceMatchers[0].config.default.addons.adInsertion.enabled, false);
});

test('rewritePeacockPlayout disables DAI flags while keeping clean origin CDN and DRM intact', () => {
  const originUrl =
    'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/pub/global/episode/master_cmaf.mpd';
  const playout = JSON.stringify({
    asset: {
      endpoints: [{ url: originUrl, cdn: 'fastly' }],
      format: { transport: 'DASH', protection: 'WIDEVINE' },
    },
    protection: {
      type: 'WIDEVINE',
      licenceAcquisitionUrl: 'https://play.ovp.peacocktv.com/drm/widevine',
    },
    adInstructions: {
      dai_PreRollEnabled: 'true',
      dai_MidRollEnabled: 'true',
    },
    thirdParties: {
      FREEWHEEL: { contentId: 'ep-1', adCompatibilityEncodingProfile: 'cmaf' },
    },
    bookmark: { position: 120 },
  });

  const result = rewritePeacockPlayout(playout, { blockAds: true });
  assert.equal(result.blocked, true);
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.adInstructions.dai_PreRollEnabled, 'false');
  assert.equal(parsed.adInstructions.dai_MidRollEnabled, 'false');
  assert.equal(parsed.asset.endpoints[0].url, originUrl);
  assert.equal(parsed.protection.type, 'WIDEVINE');
  assert.equal(parsed.bookmark.position, 120);

  // Already ad-free playout is left untouched.
  const cleanPlayout = JSON.stringify({
    asset: { endpoints: [{ url: originUrl }] },
    adInstructions: { dai_PreRollEnabled: 'false', dai_MidRollEnabled: 'false' },
  });
  assert.equal(rewritePeacockPlayout(cleanPlayout, { blockAds: true }).blocked, false);
  assert.equal(rewritePeacockPlayout(playout, { blockAds: false }).blocked, false);
});

test('Peacock URL and trusted artwork helpers parse watch URLs safely', () => {
  assert.equal(
    isPeacockUrl(
      'https://www.peacocktv.com/watch/asset/tv/law-and-order-special-victims-unit/7323295882704556112',
    ),
    true,
  );
  assert.equal(isPeacockUrl('https://evil.example/peacocktv.com'), false);
  assert.equal(
    peacockAssetFromUrl(
      'https://www.peacocktv.com/watch/asset/tv/law-and-order-special-victims-unit/7323295882704556112',
    ),
    'law-and-order-special-victims-unit',
  );
  assert.equal(
    peacockAssetFromUrl('https://www.peacocktv.com/watch/playback/vod/PVD_12345'),
    'pvd_12345',
  );
  assert.equal(peacockAssetFromUrl('https://www.peacocktv.com/watch/home'), undefined);

  assert.equal(
    isTrustedPeacockAvatarUrl(
      'https://imageservice.disco.peacocktv.com/uuid/abc/LAND_16_9/475x268?image-format=webp',
    ),
    true,
  );
  assert.equal(isTrustedPeacockAvatarUrl('https://cdn.evil.example/logo.png'), false);
});

test('patchPeacockCvsdk enforces dynamic per-session adsDisabled.Browser and disables prefetch/init ads', async () => {
  let config: PeacockRuntimeConfig = { vod: true, live: false };
  const events: PeacockBlockEvent[] = [];

  class FakeCoreVideoInternal {
    static propositionExtensions: Record<string, unknown> | undefined;
    static registerPropositionExtensions(ext: Record<string, unknown>) {
      this.propositionExtensions = ext;
    }
  }
  class FakeCoreVideoSdk extends FakeCoreVideoInternal {
    static initArg: Record<string, unknown> | undefined;
    static prefetchedItem: Record<string, unknown> | undefined;
    static async initialise(opts: Record<string, unknown>) {
      this.initArg = opts;
      this.registerPropositionExtensions({ adsDisabled: {} });
    }
    static prefetch(item: Record<string, unknown>) {
      this.prefetchedItem = item;
    }
    static getPlayerController() {
      return {
        load(item: Record<string, unknown>) {
          return item;
        },
      };
    }
  }

  patchPeacockCvsdk(
    { CoreVideoSdk: FakeCoreVideoSdk },
    { getConfig: () => config, onBlocked: (event) => events.push(event) },
  );

  // Selective VOD-only mode keeps global initialise enabled and filters per-session via adsDisabled.Browser.
  const initOpts = { sdkConfig: { addons: { adInsertion: { enabled: true } } } };
  await FakeCoreVideoSdk.initialise(initOpts);
  assert.equal(initOpts.sdkConfig.addons.adInsertion.enabled, true);

  const adsDisabled = (
    FakeCoreVideoSdk.propositionExtensions?.adsDisabled as {
      Browser: (item: unknown) => boolean;
    }
  ).Browser;
  assert.equal(adsDisabled({ type: 'VOD' }), true);
  assert.equal(adsDisabled({ type: 'Live' }), false);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.source, 'vod');

  // Turning Live blocking on takes effect immediately without re-initialising.
  config = { vod: true, live: true };
  assert.equal(adsDisabled({ type: 'SingleLiveEvent' }), true);
  assert.equal(events[1]?.source, 'live');

  // Prefetch & player controller mark sessionItem.adInsertion.disabled = true.
  const prefetchItem: Record<string, unknown> = { type: 'VOD' };
  FakeCoreVideoSdk.prefetch(prefetchItem);
  assert.deepEqual(prefetchItem.adInsertion, { disabled: true });

  const loaded = FakeCoreVideoSdk.getPlayerController().load({ type: 'Live' }) as Record<
    string,
    unknown
  >;
  assert.deepEqual(loaded.adInsertion, { disabled: true });

  // When both VOD and Live are enabled, initialise also disables global adInsertion.
  const fullInitOpts = { sdkConfig: { addons: { adInsertion: { enabled: true } } } };
  await FakeCoreVideoSdk.initialise(fullInitOpts);
  assert.equal(fullInitOpts.sdkConfig.addons.adInsertion.enabled, false);
});
