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

  const playout = 'https://play.ovp.peacocktv.com/video/playouts/';
  assert.equal(classifyPeacockPlayoutUrl(playout + 'vod'), 'vod');
  assert.equal(classifyPeacockPlayoutUrl(playout + 'live'), 'live');
  assert.equal(classifyPeacockPlayoutUrl(playout + 'event'), 'live');
  assert.equal(
    classifyPeacockPlayoutUrl('https://play.ovp.peacocktv.com/play-preview/video/playouts/vod'),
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
  const config = {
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
  };

  const rewritten = rewritePeacockBrowserConfig(config);
  assert.ok(rewritten);
  assert.equal(config.default.requestSlePreroll, true);
  assert.equal(config.default.addons.adInsertion.enabled, true);
  assert.equal(config.deviceMatchers[0]!.config.default.addons.adInsertion.enabled, true);
  const disabled = { enabled: false, forceDisableAdInsertion: true };
  config.default.requestSlePreroll = false;
  Object.assign(config.default.addons.adInsertion, disabled);
  Object.assign(config.deviceMatchers[0]!.config.default.addons.adInsertion, disabled);
  assert.deepEqual(rewritten, config);
  assert.equal(rewritePeacockBrowserConfig(rewritten), undefined);
});

test('rewritePeacockPlayout disables DAI flags while keeping clean origin CDN and DRM intact', () => {
  const originUrl =
    'https://g005-sf-us-cmaf-prd-fy.cdn.peacocktv.com/pub/global/episode/master_cmaf.mpd';
  const playout = {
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
  };

  const result = rewritePeacockPlayout(playout);
  assert.ok(result);
  assert.equal(playout.adInstructions.dai_PreRollEnabled, 'true');
  assert.deepEqual(result, {
    ...playout,
    adInstructions: { dai_PreRollEnabled: 'false', dai_MidRollEnabled: 'false' },
  });
  assert.equal(rewritePeacockPlayout(result), undefined);

  const implicit = rewritePeacockPlayout({ thirdParties: { FREEWHEEL: {} } });
  assert.ok(implicit);
  for (const payload of [
    implicit,
    { adInstructions: { dai_PreRollEnabled: 'false', dai_MidRollEnabled: 'false' } },
    '{',
    [],
    { adInstructions: [] },
    { thirdParties: { FREEWHEEL: [] } },
  ]) {
    assert.equal(rewritePeacockPlayout(payload), undefined);
  }
});

test('Peacock URL and trusted artwork helpers parse watch URLs safely', () => {
  const asset = 'https://www.peacocktv.com/watch/asset/tv/example-series/7323295882704556112';
  assert.equal(isPeacockUrl(asset), true);
  assert.equal(peacockAssetFromUrl(asset), 'example-series');
  assert.equal(
    peacockAssetFromUrl('https://www.peacocktv.com/watch/playback/vod/PVD_12345'),
    'pvd_12345',
  );
  assert.equal(peacockAssetFromUrl('https://www.peacocktv.com/watch/home'), undefined);
  for (const url of [
    'invalid',
    'https://evil.example/peacocktv.com',
    'http://peacocktv.com/watch/asset/example',
    'https://fakepeacocktv.com/watch/asset/example',
  ]) {
    assert.equal(isPeacockUrl(url), false);
    assert.equal(peacockAssetFromUrl(url), undefined);
  }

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

  const initOpts = { sdkConfig: { addons: { adInsertion: { enabled: true } } } };
  await FakeCoreVideoSdk.initialise(initOpts);
  assert.equal(FakeCoreVideoSdk.initArg, initOpts);
  assert.equal(initOpts.sdkConfig.addons.adInsertion.enabled, true);

  const adsDisabled = (
    FakeCoreVideoSdk.propositionExtensions?.adsDisabled as {
      Browser: (item: unknown) => boolean;
    }
  ).Browser;
  assert.equal(adsDisabled({ type: 'VOD' }), true);
  assert.equal(adsDisabled({ type: 'Live' }), false);
  assert.deepEqual(events, [{ source: 'vod' }]);

  config = { vod: true, live: true };
  assert.equal(adsDisabled({ type: 'SingleLiveEvent' }), true);
  assert.equal(events[1]?.source, 'live');

  const prefetchItem: Record<string, unknown> = { type: 'VOD' };
  FakeCoreVideoSdk.prefetch(prefetchItem);
  assert.equal(FakeCoreVideoSdk.prefetchedItem, prefetchItem);
  assert.deepEqual(FakeCoreVideoSdk.prefetchedItem, {
    type: 'VOD',
    adInsertion: { disabled: true },
  });

  const loaded = FakeCoreVideoSdk.getPlayerController().load({ type: 'Live' });
  assert.deepEqual(loaded.adInsertion, { disabled: true });

  const fullInitOpts = { sdkConfig: { addons: { adInsertion: { enabled: true } } } };
  await FakeCoreVideoSdk.initialise(fullInitOpts);
  assert.equal(FakeCoreVideoSdk.initArg, fullInitOpts);
  assert.deepEqual(FakeCoreVideoSdk.initArg, {
    sdkConfig: { addons: { adInsertion: { enabled: false, forceDisableAdInsertion: true } } },
  });
  assert.deepEqual(events, [{ source: 'vod' }, { source: 'live' }]);
});
