import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyYouTubeRequest } from '../src/api/YouTube/endpoints.ts';
import { withNoAdsRequest } from '../src/api/YouTube/playerRequest.ts';
import {
  cleanYouTubeTabTitle,
  extractYouTubePlayerProfile,
  fetchYouTubeOembedProfile,
} from '../src/api/YouTube/profile.ts';
import {
  isAntiAdblockPlayabilityError,
  pruneYouTubeDynamicObject,
  pruneYouTubeFeedPayload,
  pruneYouTubeParsedText,
  rewriteYouTubeJsonText,
} from '../src/api/YouTube/prune.ts';
import { createJsonObjectRewriter } from '../src/api/YouTube/watchStream.ts';
import {
  isTrustedYouTubeAvatarUrl,
  isYouTubeUrl,
  youtubeIdFromUrl,
} from '../src/platforms/YouTube/channel.ts';
import rules from '../src/platforms/YouTube/videoRules.json' with { type: 'json' };

const WATCH_URL = 'https://www.youtube.com/youtubei/v1/get_watch';
const videoOnly = { video: true, banners: false };

test('YouTube URL, video ID, and avatar host helpers match valid surfaces safely', () => {
  assert.equal(isYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(isYouTubeUrl('https://m.youtube.com/shorts/abcDEF12345'), true);
  assert.equal(isYouTubeUrl('https://music.youtube.com/watch?v=abcDEF12345'), true);
  assert.equal(isYouTubeUrl('https://www.youtube-nocookie.com/embed/abcDEF12345'), true);
  assert.equal(isYouTubeUrl('https://www.twitch.tv/demo'), false);
  assert.equal(isYouTubeUrl('http://www.youtube.com/watch?v=abcDEF12345'), false);
  assert.equal(isYouTubeUrl('https://bad.youtube.com/'), false);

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
  const kinds = {
    'https://www.youtube.com/youtubei/v1/player?key=abc': 'player',
    'https://www.youtube.com/youtubei/v1/get_watch': 'watch',
    'https://www.youtube.com/youtubei/v1/browse': 'feed',
    'https://www.youtube.com/youtubei/v1/next?key=abc': 'feed',
    'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?key=abc': 'shorts',
    'https://www.youtube.com/pagead/adview?ai=1': 'ad',
    'https://www.youtube.com/api/stats/ads?ns=yt': 'ad',
    'https://googleads.g.doubleclick.net/pagead/ads': 'ad',
    'https://www.youtube.com/get_midroll_info': 'videoAd',
    'https://rr1---sn-demo.googlevideo.com/initplayback?source=youtube&oad=1': 'videoAd',
    // Real playback and watchtime stats must never be treated as ad-only requests.
    'https://rr1---sn-demo.googlevideo.com/videoplayback?expire=123': 'none',
    'https://www.youtube.com/api/stats/watchtime?ns=yt': 'none',
    'https://www.youtube.com/api/stats/qoe': 'none',
    'https://www.youtube.com/api/stats/playback': 'none',
    'https://jnn-pa.googleapis.com/': 'none',
  };
  for (const [url, kind] of Object.entries(kinds)) {
    assert.equal(classifyYouTubeRequest(url), kind, url);
  }
});

test('YouTube initplayback rule and request hook only match an exact oad parameter', () => {
  const rule = rules.find(({ id }) => id === 106)?.condition;
  assert.ok(rule?.regexFilter);
  assert.deepEqual(rule.requestDomains, ['googlevideo.com']);
  assert.equal(rule.isUrlFilterCaseSensitive, true);
  const filter = new RegExp(rule.regexFilter);
  for (const [query, blocked] of Object.entries({
    'oad=1': true,
    'x=1&oad=0&y=2': true,
    'x&oad': true,
    'oad&x=1': true,
    'load=1': false,
    'x=1&preload=2': false,
    'x=oad=1': false,
    'x=?oad=1': false,
    'OAD=1': false,
    'oads=1': false,
  })) {
    const url = 'https://demo.googlevideo.com/initplayback?' + query;
    assert.equal(filter.test(url), blocked, query);
    assert.equal(classifyYouTubeRequest(url) === 'videoAd', blocked, query);
  }
  assert.equal(filter.test('https://demo.googlevideo.com/videoplayback?oad=1'), false);
});

test('player ad counts distinguish empty arrays and absent flags from zero and empty strings', () => {
  const payload = {
    adPlacements: 0,
    playerAds: '',
    adSlots: undefined,
    playerResponse: { adPlacements: false, playerAds: null, adSlots: [] },
  };
  assert.equal(pruneYouTubeDynamicObject(payload, videoOnly).prunedCount, 2);
  assert.deepEqual(payload, { adSlots: undefined, playerResponse: {} });
  assert.equal(rewriteYouTubeJsonText('{"playerAds":0}', WATCH_URL, videoOnly)?.text, '{}');
});

test('both Shorts lists keep their identities and require exact ad markers', () => {
  const flag = (isAd: unknown) => ({
    command: { reelWatchEndpoint: { adClientParams: { isAd } } },
  });
  const entries = [
    flag('true'),
    flag(true),
    { adSlotRenderer: undefined },
    { adSlotRenderer: null },
  ];
  const nested = [{ adSlotRenderer: false }, null, flag(true), flag(false)];
  const payload = { entries, reelWatchSequenceResponse: { entries: nested } };
  assert.equal(pruneYouTubeDynamicObject(payload, videoOnly).prunedCount, 4);
  assert.equal(payload.entries, entries);
  assert.equal(payload.reelWatchSequenceResponse.entries, nested);
  assert.deepEqual(entries, [flag('true'), { adSlotRenderer: undefined }]);
  assert.deepEqual(nested, [null, flag(false)]);
});

test('player pruning preserves heartbeat params and the signed enforcement message', () => {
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

  assert.deepEqual(pruneYouTubeDynamicObject(payload, videoOnly), {
    source: 'video',
    prunedCount: 4,
  });
  assert.equal('adPlacements' in payload, false);
  assert.equal('playerAds' in payload, false);
  assert.equal('adSlots' in payload, false);
  assert.equal(payload.adBreakHeartbeatParams, 'keep-me');
  assert.deepEqual(payload.auxiliaryUi.messageRenderers, {
    bkaEnforcementMessageViewModel: { title: 'Ad blockers violate ToS' },
    otherMessage: { keep: true },
  });
  assert.deepEqual(payload.streamingData, { formats: [{ itag: 22 }] });

  const playerResponse = { adPlacements: [{ id: 'pf1' }], streamingData: { formats: [] } };
  const prefetch = {
    endpoint: { watchEndpoint: { unserializedPrefetchData: { playerResponse } } },
  };
  assert.equal(pruneYouTubeDynamicObject(prefetch, videoOnly).prunedCount, 1);
  assert.deepEqual(playerResponse, { streamingData: { formats: [] } });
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
    rewriteYouTubeJsonText(JSON.stringify(payload), WATCH_URL, videoOnly);
  const adblockHelp = 'https://support.google.com/youtube/answer/3037019';
  const kept = rewrite({ playerResponse: refused(adblockHelp) });
  assert.equal(kept?.prunedCount, 0);
  assert.deepEqual(JSON.parse(kept.text).playerResponse.playabilityStatus.skip, {
    playabilityErrorSkipConfig: { skipOnPlayabilityError: false, delay: 5 },
  });
  assert.equal(rewrite({ playerResponse: refused('https://example.com/removed') }), undefined);
});

test('videos requested without ads start with sound, while hover previews stay muted', () => {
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
  const restored = rewriteYouTubeJsonText(payload, WATCH_URL, {
    ...options,
    adFreeVideos: new Set(['dQw4w9WgXcQ']),
  });
  assert.equal(restored?.prunedCount, 0);
  const [{ playerResponse }] = JSON.parse(restored.text);
  assert.deepEqual(playerResponse.playerConfig.audioConfig, { loudnessDb: 6 });
  assert.equal(
    rewriteYouTubeJsonText(payload, WATCH_URL, { ...options, adFreeVideos: new Set() }),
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

const allowedCreator = 'UC' + 'a'.repeat(22);
const allowedOptions = {
  video: true,
  banners: true,
  allowsAds: (payload: unknown) =>
    extractYouTubePlayerProfile(payload)?.creatorId === allowedCreator,
  adFreeVideos: new Set(['abcDEF12345']),
};

function playerWithAds(channelId = allowedCreator) {
  return {
    videoDetails: { videoId: 'abcDEF12345', channelId },
    playerConfig: { audioConfig: { muteOnStart: true } },
    adPlacements: [{ adSlotRenderer: { id: 'placement' } }],
    playerAds: [{ adSlotRenderer: { id: 'player' } }],
    adSlots: [{ adSlotRenderer: { id: 'slot' } }],
  };
}

test('banner filtering preserves player fields in mixed network and page-made payloads', () => {
  const playerResponse = playerWithAds();
  const contents = [{ adSlotRenderer: {} }, { videoRenderer: { id: 'clean' } }];
  const expectedFeed = { contents: [{ videoRenderer: { id: 'clean' } }] };
  for (const protectedData of [
    playerResponse,
    { playerResponse },
    { endpoint: { watchEndpoint: { unserializedPrefetchData: { playerResponse } } } },
    { ...playerResponse, entries: [{ adSlotRenderer: {} }] },
  ]) {
    const mixed = { ...protectedData, response: { contents, adSlots: [{ adSlotRenderer: {} }] } };
    const expected = { ...protectedData, response: expectedFeed };
    for (const options of [allowedOptions, { video: false, banners: true }]) {
      const payload = structuredClone(mixed);
      assert.equal(rewriteYouTubeJsonText(JSON.stringify(payload), WATCH_URL, options), undefined);
      assert.deepEqual(pruneYouTubeDynamicObject(payload, options, WATCH_URL), {
        source: 'banners',
        prunedCount: 2,
      });
      assert.deepEqual(payload, expected);
    }
    const parsed = structuredClone([mixed]);
    assert.equal(pruneYouTubeParsedText(parsed, { video: true, banners: true }), 2);
    assert.deepEqual(parsed, [expected]);
  }
});

test('each video in a batch follows its own creator allowance', () => {
  const other = playerWithAds('UC' + 'b'.repeat(22));
  const batch = [{ playerResponse: playerWithAds() }, { playerResponse: other }];
  const expected = [
    { playerResponse: playerWithAds() },
    {
      playerResponse: {
        videoDetails: { ...other.videoDetails },
        playerConfig: { audioConfig: {} },
      },
    },
  ];
  const rewritten = rewriteYouTubeJsonText(JSON.stringify(batch), WATCH_URL, allowedOptions);
  assert.equal(rewritten?.prunedCount, 3);
  assert.deepEqual(JSON.parse(rewritten.text), expected);
  assert.deepEqual(pruneYouTubeDynamicObject(batch, allowedOptions, WATCH_URL), {
    prunedCount: 3,
    source: 'video',
  });
  assert.deepEqual(batch, expected);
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

test('Shorts pruning removes only ad entries from reel_watch_sequence', () => {
  const payload = {
    entries: [
      { command: { reelWatchEndpoint: { videoId: 'real1' } } },
      { command: { reelWatchEndpoint: { videoId: 'ad1', adClientParams: { isAd: true } } } },
      { command: { reelWatchEndpoint: { videoId: 'real2' } } },
    ],
  };

  assert.deepEqual(pruneYouTubeDynamicObject(payload, videoOnly), {
    source: 'video',
    prunedCount: 1,
  });
  assert.deepEqual(
    payload.entries.map(({ command }) => command.reelWatchEndpoint.videoId),
    ['real1', 'real2'],
  );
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

  assert.equal(pruneYouTubeFeedPayload(payload), 4);
  assert.deepEqual(payload.contents, [
    { richItemRenderer: { content: { videoRenderer: { videoId: 'ok1' } } } },
  ]);
  assert.deepEqual(payload.engagementPanels, [
    { engagementPanelSectionListRenderer: { targetId: 'engagement-panel-comments' } },
  ]);
  assert.equal('companionSlots' in payload, false);
});

test('page-made JSON keeps player ad keys while renamed API responses are still pruned', () => {
  const options = { video: true, banners: true };
  const player = { adPlacements: [{ id: 1 }], playerAds: [{ id: 2 }], adSlots: [{ id: 3 }] };
  for (const bait of [player, { playerResponse: player }, [{ playerResponse: player }]]) {
    const before = JSON.stringify(bait);
    assert.equal(pruneYouTubeParsedText(bait, options), 0);
    assert.equal(JSON.stringify(bait), before);
  }

  const feed = { contents: [{ promotedVideoRenderer: {} }, { videoRenderer: {} }] };
  assert.equal(pruneYouTubeParsedText(feed, { video: true, banners: false }), 0);
  assert.equal(pruneYouTubeParsedText(feed, options), 1);
  assert.deepEqual(feed.contents, [{ videoRenderer: {} }]);

  // YouTube reads search pages and the watch page's second half this way.
  for (const key of ['onResponseReceivedCommands', 'watchNextResponse', 'continuationContents']) {
    const results = [{ adSlotRenderer: {} }, { videoRenderer: {} }];
    const page = { [key]: { itemSectionRenderer: { contents: results } } };
    assert.equal(pruneYouTubeParsedText(page, options), 1, key);
    assert.deepEqual(results, [{ videoRenderer: {} }]);
  }

  const renamed = 'https://www.youtube.com/youtubei/v1/renamed_player';
  assert.equal(classifyYouTubeRequest(renamed), 'api');
  const rewritten = rewriteYouTubeJsonText(JSON.stringify(player), renamed, options);
  assert.equal(rewritten?.text, '{}');
  assert.deepEqual(pruneYouTubeDynamicObject(player, options, renamed), {
    source: 'video',
    prunedCount: 3,
  });
  assert.deepEqual(player, {});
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

test('rewriteYouTubeJsonText handles XSSI prefixes and leaves feeds to the parse hooks', () => {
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

  const rewritten = rewriteYouTubeJsonText(raw, WATCH_URL, {
    video: true,
    banners: true,
  });
  assert.ok(rewritten);
  assert.ok(rewritten.text.startsWith(")]}'\n"));
  const parsed = JSON.parse(rewritten.text.slice(5)) as Array<{
    playerResponse: Record<string, unknown>;
    response: { contents: unknown[] };
  }>;
  assert.equal('adPlacements' in parsed[0]!.playerResponse, false);
  assert.equal(parsed[0]!.response.contents.length, 2);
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

  const title = 'A'.repeat(99) + 'BC';
  assert.equal(cleanYouTubeTabTitle(`(2) ${title} - YouTube`), 'A'.repeat(99) + '…');
  assert.equal(cleanYouTubeTabTitle(title.slice(0, 100)), title.slice(0, 100));
  assert.equal(cleanYouTubeTabTitle('YouTube'), undefined);

  const oembed = await fetchYouTubeOembedProfile(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, 'https://www.youtube.com/oembed');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      url: 'https://www.youtube.com/watch?v=EPAAAM9i6ug',
      format: 'json',
    });
    assert.equal(init?.credentials, 'omit');
    return Response.json({ author_name: 'Flix n Feels' });
  }, 'EPAAAM9i6ug');
  assert.deepEqual(oembed, { displayName: 'Flix n Feels' });
});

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

test('streamed get_watch keeps even and odd runs of backslashes across chunks', () => {
  const title = 'prefix' + '\\'.repeat(3) + '"}{' + '\\'.repeat(3);
  const player = JSON.stringify({ title, adSlots: [{}] });
  const bytes = new TextEncoder().encode(player);
  for (let split = 1; split < bytes.length; split++) {
    const rewriter = createJsonObjectRewriter(
      (text) => rewriteYouTubeJsonText(text, WATCH_URL, videoOnly)?.text,
    );
    assert.deepEqual(rewriter.push(bytes.subarray(0, split)), []);
    assert.deepEqual(rewriter.push(bytes.subarray(split)), [
      new TextEncoder().encode(JSON.stringify({ title })),
    ]);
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
  const decode = (parts: Uint8Array[]) => Buffer.concat(parts).toString();

  assert.equal(decode(rewriter.push(encode('[{"first":'))), '[');
  assert.equal(decode(rewriter.push(encode('1},\r\n{"sec'))), '{"first":1},\r\n');
  assert.equal(decode(rewriter.push(encode('ond":2}]'))), '{"second":2}]');
  assert.deepEqual(rewriter.flush(), []);
});

test('YouTube pruning extracts known ad durations once, ignoring offsets, skip timers, and prefetches', () => {
  const payload = {
    videoDetails: { videoId: 'content1234', lengthSeconds: '1200' },
    adPlacements: [
      {
        adPlacementRenderer: {
          config: {
            adPlacementConfig: {
              adTimeOffset: { offsetStartMilliseconds: '300000', offsetEndMilliseconds: '300000' },
            },
          },
          renderer: {
            linearAdSequenceRenderer: {
              linearAds: [
                {
                  instreamVideoAdRenderer: {
                    externalVideoId: 'adOne',
                    skipOffsetMilliseconds: 5000,
                    playerVars: 'video_id=adOne&length_seconds=15',
                  },
                },
                {
                  instreamVideoAdRenderer: {
                    externalVideoId: 'adTwo',
                    playerResponse: JSON.stringify({
                      videoDetails: { videoId: 'adTwo', lengthSeconds: '6' },
                    }),
                  },
                },
              ],
            },
          },
        },
      },
      {
        adPlacementRenderer: {
          renderer: {
            adBreakServiceRenderer: { durationMs: 999_000 },
          },
        },
      },
    ],
    // Same adOne duplicated inside adSlots must not be counted twice.
    adSlots: [
      {
        adSlotRenderer: {
          fulfillmentContent: {
            fulfilledLayout: {
              playerBytesAdLayoutRenderer: {
                adLayoutMetadata: { layoutId: 'layout-1' },
                renderingContent: {
                  instreamVideoAdRenderer: {
                    externalVideoId: 'adOne',
                    playerResponse: { videoDetails: { videoId: 'adOne', lengthSeconds: '15' } },
                  },
                },
              },
            },
          },
        },
      },
      {
        adSlotRenderer: {
          fulfillmentContent: {
            fulfilledLayout: {
              playerBytesAdLayoutRenderer: {
                renderingContent: {
                  instreamVideoAdRenderer: {
                    externalVideoId: 'adThree',
                    adDurationMs: 12_500,
                  },
                },
              },
            },
          },
        },
      },
    ],
  };

  // Skippable adOne caps at its 5s skip offset; unskippable adTwo (6s) and adThree (12.5s) keep full duration.
  const rewritten = rewriteYouTubeJsonText(
    JSON.stringify(payload),
    'https://www.youtube.com/youtubei/v1/player',
    videoOnly,
  );
  assert.equal(rewritten?.savedSec, 23.5);

  const creditedAdIds = new Set<string>();
  const scoped = { ...videoOnly, activeVideoId: 'content1234', creditedAdIds };
  assert.equal(pruneYouTubeDynamicObject(structuredClone(payload), scoped).savedSec, 23.5);
  // Repeated player response for the same video must not recount already-credited ads.
  assert.equal(pruneYouTubeDynamicObject(structuredClone(payload), scoped).savedSec, undefined);

  // A /player prefetch for another video is still pruned but credits no time to the active video.
  const otherVideo = structuredClone(payload);
  otherVideo.videoDetails.videoId = 'otherVid999';
  const prefetchedResult = pruneYouTubeDynamicObject(otherVideo, scoped);
  assert.equal(prefetchedResult.source, 'video');
  assert.equal(prefetchedResult.savedSec, undefined);

  // Prefetched recommended videos must not credit time saved.
  const prefetch = {
    endpoint: {
      watchEndpoint: {
        unserializedPrefetchData: {
          playerResponse: {
            adPlacements: [
              { instreamVideoAdRenderer: { externalVideoId: 'pfAd', lengthSeconds: '30' } },
            ],
          },
        },
      },
    },
  };
  assert.equal(pruneYouTubeDynamicObject(prefetch, videoOnly).savedSec, undefined);

  // Allowed creators save 0 seconds because ads are kept.
  const allowed = structuredClone(payload);
  assert.equal(
    pruneYouTubeDynamicObject(allowed, { ...videoOnly, allowsAds: () => true }).savedSec,
    undefined,
  );
});
