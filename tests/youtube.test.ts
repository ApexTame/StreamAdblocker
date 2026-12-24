import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyYouTubeRequest,
  isYouTubeAdRequestUrl,
  isYouTubeFeedApiUrl,
  isYouTubePlayerApiUrl,
  isYouTubeShortsApiUrl,
} from '../src/api/YouTube/endpoints.ts';
import { hasObjectPath, pruneObjectPaths } from '../src/api/YouTube/objectPrune.ts';
import { withNoAdsRequest } from '../src/api/YouTube/playerRequest.ts';
import {
  cleanYouTubeTabTitle,
  extractYouTubePlayerProfile,
  fetchYouTubeOembedProfile,
} from '../src/api/YouTube/profile.ts';
import {
  hasYouTubeAdMarkers,
  isAntiAdblockPlayabilityError,
  pruneYouTubeDynamicObject,
  pruneYouTubeFeedPayload,
  pruneYouTubeParsedText,
  pruneYouTubePlayerPayload,
  pruneYouTubeShortsPayload,
  rewriteYouTubeJsonText,
} from '../src/api/YouTube/prune.ts';
import { createJsonObjectRewriter } from '../src/api/YouTube/watchStream.ts';
import {
  isTrustedYouTubeAvatarUrl,
  isYouTubeUrl,
  youtubeIdFromUrl,
} from '../src/platforms/YouTube/channel.ts';

test('YouTube URL, video ID, and avatar host helpers match valid surfaces safely', () => {
  assert.equal(isYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(isYouTubeUrl('https://m.youtube.com/shorts/abcDEF12345'), true);
  assert.equal(isYouTubeUrl('https://music.youtube.com/watch?v=abcDEF12345'), true);
  assert.equal(isYouTubeUrl('https://www.youtube-nocookie.com/embed/abcDEF12345'), true);
  assert.equal(isYouTubeUrl('https://www.twitch.tv/demo'), false);

  assert.equal(youtubeIdFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12'), 'dQw4w9WgXcQ');
  assert.equal(youtubeIdFromUrl('https://www.youtube.com/shorts/abcDEF12345'), 'abcDEF12345');
  assert.equal(youtubeIdFromUrl('https://www.youtube.com/live/xyz98765432'), 'xyz98765432');
  assert.equal(youtubeIdFromUrl('https://www.youtube.com/@Creator.Name/videos'), 'Creator_Name');
  assert.equal(youtubeIdFromUrl('https://www.youtube.com/'), undefined);

  assert.equal(
    isTrustedYouTubeAvatarUrl('https://yt3.ggpht.com/ytc/AIdro_demo=s88-c-k-c0x00ffffff-no-rj'),
    true,
  );
  assert.equal(isTrustedYouTubeAvatarUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg'), true);
  assert.equal(isTrustedYouTubeAvatarUrl('https://evil.example/avatar.png'), false);
});

test('YouTube endpoint classifiers separate player, Shorts, feed, and ad-only endpoints', () => {
  assert.equal(isYouTubePlayerApiUrl('https://www.youtube.com/youtubei/v1/player?key=abc'), true);
  assert.equal(isYouTubePlayerApiUrl('https://www.youtube.com/youtubei/v1/get_watch'), true);
  assert.equal(isYouTubePlayerApiUrl('https://www.youtube.com/youtubei/v1/browse'), false);

  assert.equal(
    isYouTubeShortsApiUrl('https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?key=abc'),
    true,
  );
  assert.equal(isYouTubeFeedApiUrl('https://www.youtube.com/youtubei/v1/next?key=abc'), true);

  assert.equal(isYouTubeAdRequestUrl('https://www.youtube.com/pagead/adview?ai=1'), true);
  assert.equal(isYouTubeAdRequestUrl('https://www.youtube.com/api/stats/ads?ns=yt'), true);
  assert.equal(isYouTubeAdRequestUrl('https://googleads.g.doubleclick.net/pagead/ads'), true);
  assert.equal(
    isYouTubeAdRequestUrl(
      'https://rr1---sn-demo.googlevideo.com/initplayback?source=youtube&oad=1',
    ),
    true,
  );
  // Real playback and watchtime stats must never be treated as ad-only requests.
  assert.equal(
    isYouTubeAdRequestUrl('https://rr1---sn-demo.googlevideo.com/videoplayback?expire=123'),
    false,
  );
  assert.equal(isYouTubeAdRequestUrl('https://www.youtube.com/api/stats/watchtime?ns=yt'), false);
});

test('pruneObjectPaths supports dot, [], [-], {}, *, requiredPaths, and matchValue', () => {
  const payload = {
    marker: true,
    items: [
      { id: 'keep', flags: { ad: false } },
      { id: 'drop', flags: { ad: true } },
    ],
    groups: {
      a: { secretAd: [1, 2] },
      b: { keep: 'ok' },
    },
  };

  assert.equal(hasObjectPath(payload, 'groups.{}.secretAd'), true);
  assert.equal(hasObjectPath(payload, 'groups.{}.missing'), false);

  const skipped = pruneObjectPaths(payload, [
    { anyRequiredPaths: ['nonexistent'], paths: ['items.[-].flags.ad'] },
  ]);
  assert.equal(skipped.changed, false);

  const pruned = pruneObjectPaths(payload, [
    {
      anyRequiredPaths: ['marker'],
      paths: ['items.[-].flags.ad'],
      matchValue: (v) => v === true,
    },
    {
      paths: ['groups.*.secretAd'],
    },
  ]);
  assert.equal(pruned.changed, true);
  assert.equal(pruned.prunedCount, 3);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0]?.id, 'keep');
  assert.equal('secretAd' in payload.groups.a, false);
  assert.equal(payload.groups.b.keep, 'ok');
});

test('pruneYouTubePlayerPayload strips ad keys while preserving heartbeat params and the signed enforcement message', () => {
  const payload = {
    videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Demo Video' },
    adPlacements: [{ adPlacementRenderer: { config: {} } }],
    playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
    adSlots: [{ adSlotRenderer: {} }, { adSlotRenderer: {} }],
    adBreakHeartbeatParams: 'keep-me',
    auxiliaryUi: {
      messageRenderers: {
        bkaEnforcementMessageViewModel: { title: 'Ad blockers violate ToS' },
        otherMessage: { keep: true },
      },
    },
    streamingData: { formats: [{ itag: 22 }] },
  };

  const result = pruneYouTubePlayerPayload(payload);
  assert.equal(result.changed, true);
  assert.equal(result.prunedCount, 4);
  assert.equal('adPlacements' in payload, false);
  assert.equal('playerAds' in payload, false);
  assert.equal('adSlots' in payload, false);
  assert.equal(payload.adBreakHeartbeatParams, 'keep-me');
  assert.deepEqual(payload.auxiliaryUi.messageRenderers, {
    bkaEnforcementMessageViewModel: { title: 'Ad blockers violate ToS' },
    otherMessage: { keep: true },
  });
  assert.deepEqual(payload.streamingData, { formats: [{ itag: 22 }] });

  const prefetch = {
    endpoint: {
      watchEndpoint: {
        unserializedPrefetchData: {
          playerResponse: {
            adPlacements: [{ id: 'pf1' }],
            streamingData: { formats: [] },
          },
        },
      },
    },
  };
  assert.equal(pruneYouTubePlayerPayload(prefetch).changed, true);
  assert.equal(
    'adPlacements' in prefetch.endpoint.watchEndpoint.unserializedPrefetchData.playerResponse,
    false,
  );
});

test('refused videos stay on screen while other unplayable videos still skip', () => {
  const refused = (url: string) => ({
    videoDetails: { videoId: 'dQw4w9WgXcQ' },
    playabilityStatus: {
      status: 'UNPLAYABLE',
      skip: { playabilityErrorSkipConfig: { skipOnPlayabilityError: true, delay: 5 } },
      errorScreen: {
        playerErrorMessageRenderer: {
          subreason: { runs: [{ type: 'WEB_PAGE_TYPE_UNKNOWN', url }] },
        },
      },
    },
  });
  const rewrite = (payload: unknown) =>
    rewriteYouTubeJsonText(
      JSON.stringify(payload),
      'https://www.youtube.com/youtubei/v1/get_watch',
      { video: true, banners: false },
    );
  const adblockHelp = 'https://support.google.com/youtube/answer/3037019';
  const kept = rewrite({ playerResponse: refused(adblockHelp) });
  assert.equal(kept?.source, 'video');
  assert.deepEqual(JSON.parse(kept.text).playerResponse.playabilityStatus.skip, {
    playabilityErrorSkipConfig: { skipOnPlayabilityError: false, delay: 5 },
  });
  assert.equal(rewrite({ playerResponse: refused('https://example.com/removed') }), undefined);
});

test('videos requested without ads start with sound, while hover previews stay muted', () => {
  const url = 'https://www.youtube.com/youtubei/v1/get_watch';
  const payload = JSON.stringify([
    {
      playerResponse: {
        videoDetails: { videoId: 'dQw4w9WgXcQ' },
        playabilityStatus: { status: 'OK' },
        playerConfig: { audioConfig: { muteOnStart: true, loudnessDb: 6 } },
      },
    },
  ]);
  const options = { video: true, banners: true };
  const restored = rewriteYouTubeJsonText(payload, url, {
    ...options,
    adFreeVideos: new Set(['dQw4w9WgXcQ']),
  });
  assert.equal(restored?.prunedCount, 0);
  const [{ playerResponse }] = JSON.parse(restored.text);
  assert.deepEqual(playerResponse.playerConfig.audioConfig, { loudnessDb: 6 });
  assert.equal(
    rewriteYouTubeJsonText(payload, url, { ...options, adFreeVideos: new Set() }),
    undefined,
  );

  const preview = {
    context: {},
    playbackContext: {},
    videoId: 'a',
    params: btoa('\x60\x01\xc8\x01\x01'),
  };
  assert.equal(withNoAdsRequest(preview), preview);
});

test('allowed creators keep their player ads', () => {
  const payload = { playerResponse: { adPlacements: [{ id: 1 }] } };
  const url = 'https://www.youtube.com/youtubei/v1/get_watch';
  const options = { video: true, banners: true, allowsAds: () => true };
  assert.equal(rewriteYouTubeJsonText(JSON.stringify(payload), url, options), undefined);
  assert.equal(pruneYouTubeDynamicObject(payload, options, url).prunedCount, 0);
  assert.deepEqual(payload.playerResponse.adPlacements, [{ id: 1 }]);
});

test('isAntiAdblockPlayabilityError identifies answer/3037019 errors and ignores real captchas', () => {
  const antiAdblockError = {
    playabilityStatus: {
      status: 'UNPLAYABLE',
      errorScreen: {
        playerInterstitialRenderer: {
          content: {
            interstitialViewModel: {
              description: {
                commandRuns: [
                  {
                    onTap: {
                      innertubeCommand: {
                        commandMetadata: {
                          webCommandMetadata: {
                            webPageType: 'WEB_PAGE_TYPE_UNKNOWN',
                            url: 'https://support.google.com/youtube/answer/3037019',
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
  };
  assert.equal(isAntiAdblockPlayabilityError(antiAdblockError), true);

  const captchaError = {
    playabilityStatus: {
      status: 'UNPLAYABLE',
      errorScreen: {
        playerErrorMessageRenderer: {
          playerCaptchaViewModel: { challenge: true },
          subreason: {
            runs: [
              {
                webPageType: 'WEB_PAGE_TYPE_UNKNOWN',
                url: 'https://support.google.com/youtube/answer/3037019',
              },
            ],
          },
        },
      },
    },
  };
  assert.equal(isAntiAdblockPlayabilityError(captchaError), false);
});

test('pruneYouTubeShortsPayload removes only ad entries from reel_watch_sequence', () => {
  const payload = {
    entries: [
      { command: { reelWatchEndpoint: { videoId: 'real1' } } },
      { command: { reelWatchEndpoint: { videoId: 'ad1', adClientParams: { isAd: true } } } },
      { command: { reelWatchEndpoint: { videoId: 'real2' } } },
    ],
  };

  const result = pruneYouTubeShortsPayload(payload);
  assert.equal(result.changed, true);
  assert.equal(result.prunedCount, 1);
  assert.equal(payload.entries.length, 2);
  assert.equal(payload.entries[0]?.command.reelWatchEndpoint.videoId, 'real1');
  assert.equal(payload.entries[1]?.command.reelWatchEndpoint.videoId, 'real2');
});

test('pruneYouTubeFeedPayload strips sponsored cards and ad engagement panels while keeping normal items', () => {
  const payload = {
    contents: [
      { richItemRenderer: { content: { videoRenderer: { videoId: 'ok1' } } } },
      { richItemRenderer: { content: { adSlotRenderer: { slotId: 'slot1' } } } },
      { promotedSparklesWebRenderer: { title: 'Sponsored' } },
    ],
    engagementPanels: [
      { engagementPanelSectionListRenderer: { targetId: 'engagement-panel-ads' } },
      { engagementPanelSectionListRenderer: { targetId: 'engagement-panel-comments' } },
    ],
    companionSlots: [{ id: 'c1' }],
  };

  const result = pruneYouTubeFeedPayload(payload);
  assert.equal(result.changed, true);
  assert.equal(result.prunedCount, 4);
  assert.equal(payload.contents.length, 1);
  assert.equal(payload.engagementPanels.length, 1);
  assert.equal('companionSlots' in payload, false);
});

test('pruneYouTubeDynamicObject cleans arbitrary endpoints and respects toggle flags', () => {
  const unlistedPayload = {
    adPlacements: [{ id: 'dyn1' }],
    auxiliaryUi: { messageRenderers: { bkaEnforcementMessageViewModel: { active: true } } },
    streamingData: { formats: [{ itag: 18 }] },
  };
  const outcome = pruneYouTubeDynamicObject(
    unlistedPayload,
    { video: true, banners: true },
    'https://www.youtube.com/youtubei/v1/future_endpoint',
  );
  assert.equal(outcome.source, 'video');
  assert.equal(outcome.quality, 'Video');
  assert.equal(outcome.prunedCount, 1);
  assert.equal('adPlacements' in unlistedPayload, false);
  assert.deepEqual(unlistedPayload.auxiliaryUi.messageRenderers, {
    bkaEnforcementMessageViewModel: { active: true },
  });

  const feedOnly = {
    contents: [{ promotedVideoRenderer: { id: 'p1' } }, { videoRenderer: { id: 'v1' } }],
  };
  const feedOutcome = pruneYouTubeDynamicObject(feedOnly, { video: false, banners: true });
  assert.equal(feedOutcome.source, 'banners');
  assert.equal(feedOnly.contents.length, 1);
});

test('page-made JSON keeps player ad keys while renamed API responses are still pruned', () => {
  const options = { video: true, banners: true };
  const player = { adPlacements: [{ id: 1 }], playerAds: [{ id: 2 }], adSlots: [{ id: 3 }] };
  for (const bait of [player, { playerResponse: player }, [{ playerResponse: player }]]) {
    const before = JSON.stringify(bait);
    assert.equal(pruneYouTubeParsedText(bait, options).changed, false);
    assert.equal(JSON.stringify(bait), before);
  }

  const feed = { contents: [{ promotedVideoRenderer: {} }, { videoRenderer: {} }] };
  assert.equal(pruneYouTubeParsedText(feed, { video: true, banners: false }).changed, false);
  assert.equal(pruneYouTubeParsedText(feed, options).changed, true);
  assert.equal(feed.contents.length, 1);

  const renamed = 'https://www.youtube.com/youtubei/v1/renamed_player';
  assert.equal(classifyYouTubeRequest(renamed), 'api');
  const rewritten = rewriteYouTubeJsonText(JSON.stringify(player), renamed, options);
  assert.equal(rewritten?.text, '{}');
});

test('withNoAdsRequest tags only player requests and keeps existing params', () => {
  const context = { client: { clientName: 'WEB' } };
  const player = { context, playbackContext: {}, videoId: 'abcDEF12345' };
  assert.deepEqual(withNoAdsRequest(player), { ...player, params: 'eAE' });
  assert.equal('params' in player, false);

  // Existing params keep their bytes, whether plain, URL-safe, or percent-encoded.
  const decode = (value: string) => Buffer.from(value, 'base64url').toString('latin1');
  for (const params of ['ygUGbGFwdG9w', 'YAE=', 'YAE%3D', '-_-_']) {
    const tagged = withNoAdsRequest({ ...player, params }) as { params: string };
    assert.equal(decode(tagged.params), decode(decodeURIComponent(params)) + '\x78\x01', params);
    assert.match(tagged.params, /^[\w-]+$/);
  }
  assert.deepEqual(withNoAdsRequest({ ...player, params: '%' }), { ...player, params: '%' });

  const watch = { context, playerRequest: player, watchNextRequest: { videoId: 'x' } };
  assert.deepEqual(withNoAdsRequest(watch), {
    ...watch,
    playerRequest: { ...player, params: 'eAE' },
  });

  for (const other of [
    { context, browseId: 'FEwhat_to_watch' },
    { playbackContext: {} },
    [1],
    'x',
  ]) {
    assert.equal(withNoAdsRequest(other), other);
  }
});

test('rewriteYouTubeJsonText handles XSSI prefixes and respects video vs banners settings', () => {
  const raw =
    ")]}'\n" +
    JSON.stringify([
      {
        playerResponse: {
          videoDetails: { videoId: 'abcDEF12345' },
          adPlacements: [{ id: 1 }],
        },
        response: {
          contents: [{ adSlotRenderer: { id: 's1' } }, { videoRenderer: { videoId: 'v2' } }],
        },
      },
    ]);

  const rewritten = rewriteYouTubeJsonText(raw, 'https://www.youtube.com/youtubei/v1/get_watch', {
    video: true,
    banners: true,
  });
  assert.ok(rewritten);
  assert.equal(rewritten.source, 'video');
  assert.ok(rewritten.text.startsWith(")]}'\n"));
  const parsed = JSON.parse(rewritten.text.slice(5)) as Array<{
    playerResponse: Record<string, unknown>;
    response: { contents: unknown[] };
  }>;
  assert.equal('adPlacements' in parsed[0]!.playerResponse, false);
  assert.equal(parsed[0]!.response.contents.length, 1);

  assert.equal(hasYouTubeAdMarkers('{"videoDetails":{"videoId":"abc12345678"}}'), false);
  assert.equal(hasYouTubeAdMarkers('{"adPlacements":[{"id":1}]}'), true);
  assert.equal(hasYouTubeAdMarkers('{"tiny":1}'), false);

  assert.equal(
    rewriteYouTubeJsonText(raw, 'https://www.youtube.com/youtubei/v1/get_watch', {
      video: false,
      banners: false,
    }),
    undefined,
  );
});

test('YouTube profile helpers extract creator names from player payloads, oEmbed, and long tab titles', async () => {
  assert.deepEqual(
    extractYouTubePlayerProfile({
      videoDetails: { videoId: 'EPAAAM9i6ug', author: 'Flix n Feels' },
    }),
    { id: 'EPAAAM9i6ug', displayName: 'Flix n Feels' },
  );
  assert.deepEqual(
    extractYouTubePlayerProfile([
      { playerResponse: { videoDetails: { videoId: 'dQw4w9WgXcQ', author: 'Rick Astley' } } },
    ]),
    { id: 'dQw4w9WgXcQ', displayName: 'Rick Astley' },
  );

  const longTitle =
    '(2) The Amazing Spider-Man (2012) | First Time Watching | The Spider-Man Nobody Talks About Enough 🕷️ - YouTube';
  const cleaned = cleanYouTubeTabTitle(longTitle);
  assert.ok(cleaned);
  assert.ok(cleaned.length <= 100);
  assert.ok(cleaned.startsWith('The Amazing Spider-Man (2012)'));
  assert.equal(cleanYouTubeTabTitle('YouTube'), undefined);

  const oembed = await fetchYouTubeOembedProfile(async (input) => {
    const url = String(input);
    assert.ok(url.startsWith('https://www.youtube.com/oembed?'));
    return new Response(JSON.stringify({ author_name: 'Flix n Feels' }), { status: 200 });
  }, 'EPAAAM9i6ug');
  assert.deepEqual(oembed, { displayName: 'Flix n Feels' });
});

const WATCH_URL = 'https://www.youtube.com/youtubei/v1/get_watch';

function streamWatch(body: string, chunkSize: number): string[] {
  const bytes = new TextEncoder().encode(body);
  const rewriter = createJsonObjectRewriter(
    (text) => rewriteYouTubeJsonText(text, WATCH_URL, { video: true, banners: true })?.text,
  );
  const parts: Uint8Array[] = [];
  for (let index = 0; index < bytes.length; index += chunkSize) {
    parts.push(...rewriter.push(bytes.subarray(index, index + chunkSize)));
  }
  parts.push(...rewriter.flush());
  assert.ok(parts.every((part) => part.length > 0));
  const decoder = new TextDecoder();
  return parts.map((part) => decoder.decode(part, { stream: true }));
}

test('streamed get_watch objects are cleaned at every chunk boundary', () => {
  const title = 'Braces } { and \\"quotes\\" \\\\ in 日本語 🎬';
  const player = `{"playerResponse":{"videoDetails":{"title":"${title}"},"adPlacements":[{"a":"}"}]}}`;
  const next = `{"watchNextResponse":{"title":"${title}"}}`;
  const body = `[${player},\r\n${next}]\n`;

  for (const chunkSize of [1, 2, 3, 7, 64, 4096]) {
    const output = streamWatch(body, chunkSize).join('');
    const [first, second] = JSON.parse(output) as [
      { playerResponse: Record<string, unknown> },
      unknown,
    ];
    assert.equal('adPlacements' in first.playerResponse, false);
    assert.deepEqual(
      first.playerResponse.videoDetails,
      JSON.parse(player).playerResponse.videoDetails,
    );
    assert.deepEqual(second, JSON.parse(next));
    assert.ok(output.endsWith(`,\r\n${next}]\n`));
  }
});

test('streamed get_watch bodies pass through unchanged without ads or when malformed', () => {
  for (const body of [
    '[{"a":{"b":"}"}},\r\n{"c":1}]',
    '{"playerResponse":{"videoDetails":{}}}',
    ')]}\'\n{"ok":true}',
    '[{"playerResponse":{"adPlacements":[{"cut',
    '[{"playerResponse":{"adPlacements":[broken]}}]',
    '',
  ]) {
    for (const chunkSize of [1, 5, 4096]) {
      assert.equal(streamWatch(body, chunkSize).join(''), body);
    }
  }
});

test('streamed get_watch objects are released before the next one arrives', () => {
  const rewriter = createJsonObjectRewriter(() => undefined);
  const encode = (text: string) => new TextEncoder().encode(text);
  const decode = (parts: Uint8Array[]) => parts.map((part) => new TextDecoder().decode(part));

  assert.deepEqual(decode(rewriter.push(encode('[{"first":'))), ['[']);
  assert.deepEqual(decode(rewriter.push(encode('1},\r\n{"sec'))), ['{"first":1}', ',\r\n']);
  assert.deepEqual(decode(rewriter.push(encode('ond":2}]'))), ['{"second":2}', ']']);
  assert.deepEqual(rewriter.flush(), []);
});
