import assert from 'node:assert/strict';
import test from 'node:test';
import {
  headersWithoutDeviceId,
  isCsaiOrVodAdUrl,
  rewritePageTokenRequest,
} from '../src/api/Twitch/gql.ts';
import { isHermesHost, parseCommercialEvent } from '../src/api/Twitch/hermes.ts';
import { fetchTwitchChannelProfile, inspectGqlResponse } from '../src/api/Twitch/profile.ts';
import { createBackupPool } from '../src/platforms/Twitch/playback/backups.ts';
import { blankSegmentResponse } from '../src/platforms/Twitch/playback/blank.ts';
import {
  archiveWindow,
  blankAdSegments,
  detectAds,
  hasAds,
  playlistKey,
  streamFromUrl,
} from '../src/platforms/Twitch/playback/hls.ts';
import { filterPlaylists } from '../src/platforms/Twitch/playback/playback.ts';
import { isActivity, type Activity } from '../src/shared/types.ts';

const origin = 'https://usher.ttvnw.net/api/v2/channel/hls/';
const cdn = 'https://test.playlist.ttvnw.net/v1/playlist/';
const master = origin + 'demo.m3u8?token=private&sig=private&parent_domains=twitch.tv';
const media = cdn + 'native.m3u8';
const playlist = (name: string) =>
  '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="avc1.4d40",FRAME-RATE=60\n' +
  cdn +
  name +
  '.m3u8';
const windowAt = (n: number, title = 'live', live?: number) =>
  '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:' +
  n +
  (live !== undefined ? '\n#EXT-X-TWITCH-LIVE-SEQUENCE:' + live : '') +
  '\n#EXTINF:2,' +
  title +
  '\nhttps://test.ttvnw.net/' +
  n +
  '.ts';
const ad = (n: number) => windowAt(n, 'Amazon|ad-' + n);

function fixture() {
  const events: Activity[] = [];
  const calls: string[] = [];
  let backups = 0;
  const state = {
    native: windowAt(10),
    backupBody: (name: string) => windowAt(name === 'backup1' ? 11 : 12),
    archiveAvailable: false,
    archiveBody: [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-TWITCH-ELAPSED-SECS:0.000',
      '#EXTINF:10.000,',
      '0.ts',
      '#EXTINF:10.000,',
      '1.ts',
      '#EXTINF:10.000,',
      '2.ts',
    ].join('\n'),
    whitelisted: false,
  };

  const fetch = filterPlaylists(
    async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.href);
      if (url.hostname === 'gql.twitch.tv') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (typeof body.query === 'string' && body.query.includes('videos(')) {
          return Response.json({
            data: {
              user: {
                videos: {
                  edges: state.archiveAvailable
                    ? [{ node: { id: '999', status: 'RECORDING' } }]
                    : [],
                },
              },
            },
          });
        }
        if (body.variables?.isVod) {
          return Response.json({
            data: { videoPlaybackAccessToken: { value: 'vodtok', signature: 'vodsig' } },
          });
        }
        return Response.json({
          data: {
            streamPlaybackAccessToken: {
              value: JSON.stringify({ player_type: body.variables?.playerType }),
              signature: 'sig-' + body.variables?.playerType + '-' + body.variables?.platform,
            },
          },
        });
      }
      if (url.hostname === 'usher.ttvnw.net') {
        if (url.pathname.startsWith('/vod/')) {
          return new Response(playlist('archive'));
        }
        const sig = url.searchParams.get('sig') ?? '';
        if (sig.startsWith('sig-')) {
          return new Response(playlist('backup' + ++backups));
        }
        return new Response(playlist('native'));
      }
      if (url.href.startsWith(media)) return new Response(state.native);
      if (url.href.startsWith(cdn + 'archive')) return new Response(state.archiveBody);
      if (url.href.startsWith(cdn + 'backup')) {
        return new Response(state.backupBody(url.pathname.split('/').at(-1)!.split('.')[0]!));
      }
      return new Response('not found', { status: 404 });
    },
    {
      isWhitelisted: () => state.whitelisted,
      getGqlHeaders: () => ({ Authorization: 'OAuth test-token' }),
      candidates: [
        { id: 'site@android', playerType: 'site', platform: 'android', hd: true },
        { id: 'embed@web', playerType: 'embed', platform: 'web', hd: true },
      ],
      onActivity: (event) => events.push(event),
    },
  );

  return { fetch, state, events, calls, poll: async () => (await fetch(media)).text() };
}

test('three ads, a clean gap, and a dirty backup all stay clean and return to idle', async (t) => {
  const now = t.mock.method(Date, 'now', () => 10000);
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  assert.equal(await poll(), windowAt(10));

  state.native = ad(11);
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.source, 'backup');

  // Short clean gap between commercials keeps protection active.
  now.mock.mockImplementation(() => 12000);
  state.native = windowAt(12);
  assert.equal(await poll(), windowAt(12));
  assert.equal(events.at(-1)?.state, 'blocking');

  // Next ad contaminates backup1 -> seamlessly rotates to backup2.
  state.native = ad(13);
  state.backupBody = (name) => (name === 'backup1' ? ad(13) : windowAt(13));
  assert.equal(await poll(), windowAt(13));

  // Third consecutive ad stays clean on backup2.
  state.native = ad(14);
  state.backupBody = () => windowAt(14);
  assert.equal(await poll(), windowAt(14));

  // Three clean native polls over >= 6s restore idle state.
  for (let n = 15; n <= 17; n++) {
    now.mock.mockImplementation(() => 12000 + (n - 14) * 2500);
    state.native = windowAt(n);
    assert.equal(await poll(), state.native);
  }
  assert.equal(events.at(-1)?.state, 'idle');
});

test('falls back to live recording archive when every live backup has ads', async () => {
  const { fetch, state, events, poll } = fixture();
  state.archiveAvailable = true;
  await fetch(master);
  await poll();
  state.native = ad(11);
  state.backupBody = () => ad(11);
  const result = await poll();
  assert.ok(!hasAds(result));
  assert.ok(result.includes('https://test.playlist.ttvnw.net/v1/playlist/1.ts'));
  assert.ok(result.includes('https://test.playlist.ttvnw.net/v1/playlist/2.ts'));
  assert.ok(!result.includes('#EXT-X-PLAYLIST-TYPE:EVENT'));
  assert.equal(events.at(-1)?.source, 'archive');
});

test('falls back to blank segments when no backup or archive is clean', async () => {
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  await poll();
  state.native = ad(11);
  state.backupBody = () => ad(11);
  const result = await poll();
  assert.ok(result.includes('https://test.ttvnw.net/11.ts'));
  assert.equal(events.at(-1)?.source, 'blank');
  const segmentRes = await fetch('https://test.ttvnw.net/11.ts');
  assert.equal(segmentRes.status, 200);
  assert.equal(segmentRes.headers.get('content-type'), 'video/mp2t');
  assert.ok((await segmentRes.arrayBuffer()).byteLength > 100);
});

test('whitelisted channels, VODs, and unrelated origins stay untouched', async () => {
  const { fetch, state, poll } = fixture();
  state.whitelisted = true;
  state.native = ad(5);
  await fetch(master);
  assert.equal(await poll(), ad(5));
  assert.equal(streamFromUrl(new URL('https://usher.ttvnw.net/vod/1234.m3u8')), undefined);
  assert.equal(streamFromUrl(new URL('https://example.com/channel/hls/demo.m3u8')), undefined);
});

test('rewrites live page PlaybackAccessToken to embed without device id, skipping whitelisted and PbP', () => {
  const make = (vars: object) =>
    JSON.stringify({ operationName: 'PlaybackAccessToken', variables: vars });
  const live = rewritePageTokenRequest(
    make({ isLive: true, isVod: false, login: 'demo', playerType: 'site' }),
    (ch) => ch === 'allowed',
  );
  assert.ok(live?.stripDeviceId);
  assert.equal(JSON.parse(live.body).variables.playerType, 'embed');

  assert.equal(
    rewritePageTokenRequest(
      make({ isLive: true, isVod: false, login: 'allowed', playerType: 'site' }),
      (ch) => ch === 'allowed',
    ),
    undefined,
  );
  assert.equal(
    rewritePageTokenRequest(
      make({ isLive: true, isVod: false, login: 'demo', playerType: 'picture-by-picture' }),
      () => false,
    ),
    undefined,
  );
  assert.equal(
    rewritePageTokenRequest(
      make({ isLive: false, isVod: true, login: '', playerType: 'site' }),
      () => false,
    ),
    undefined,
  );
});

test('blocks edge.ads.twitch.tv everywhere and amazon-adsystem.com on VOD pages', () => {
  assert.equal(isCsaiOrVodAdUrl('https://edge.ads.twitch.tv/v1/ad', '/demo'), true);
  assert.equal(isCsaiOrVodAdUrl('https://aax.amazon-adsystem.com/e/dtb/bid', '/demo'), false);
  assert.equal(
    isCsaiOrVodAdUrl('https://aax.amazon-adsystem.com/e/dtb/bid', '/videos/12345'),
    true,
  );
  assert.equal(isCsaiOrVodAdUrl('https://gql.twitch.tv/gql', '/videos/12345'), false);
});

test('archiveWindow turns a recording EVENT playlist into a rolling live window', () => {
  const dvr = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-TWITCH-ELAPSED-SECS:0.000',
    '#EXT-X-MAP:URI="init-0.mp4"',
    '#EXTINF:10.000,',
    '0.mp4',
    '#EXTINF:10.000,',
    '1.mp4',
    '#EXTINF:10.000,',
    '2.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const first = archiveWindow(dvr, 'https://vod.cloudfront.net/abc/index-dvr.m3u8', null, 50);
  assert.ok(first);
  assert.match(first.text, /#EXT-X-MEDIA-SEQUENCE:50/);
  assert.match(first.text, /#EXT-X-TWITCH-ELAPSED-SECS:10\.000/);
  assert.match(first.text, /URI="https:\/\/vod\.cloudfront\.net\/abc\/init-0\.mp4"/);
  assert.ok(first.text.includes('https://vod.cloudfront.net/abc/1.mp4'));
  assert.ok(first.text.includes('https://vod.cloudfront.net/abc/2.mp4'));
  assert.ok(!first.text.includes('/0.mp4'));
  assert.ok(!first.text.includes('#EXT-X-ENDLIST'));
  assert.ok(!first.text.includes('#EXT-X-PLAYLIST-TYPE'));
  assert.ok(first.text.includes('#EXT-X-START:TIME-OFFSET=-4.0,PRECISE=NO'));
});

test('poll query parameters match their rendition and ad detection classifies SSAI vs marked live', () => {
  assert.equal(playlistKey(new URL(media + '?_HLS_msn=22')), playlistKey(new URL(media)));
  assert.notEqual(playlistKey(new URL(media)), playlistKey(new URL(cdn + 'other.m3u8')));

  assert.equal(
    detectAds(
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"\n#EXTINF:2,live\nhttps://a.ttvnw.net/1.ts',
    ).kind,
    'marked_live',
  );
  assert.equal(
    detectAds(
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"\n#EXTINF:2,Amazon|2\nhttps://a.ttvnw.net/1.ts',
    ).kind,
    'ssai',
  );
  assert.equal(
    detectAds(
      '#EXT-X-DATERANGE:CLASS="twitch-session"\n#EXTINF:2,live\nhttps://t.ttvnw.net/adsfan.ts',
    ).kind,
    'none',
  );
});

function pictureByPictureFixture(heights: readonly (480 | 720 | 1080)[]) {
  const events: Activity[] = [];
  const anonGqlHeaders: Record<string, string>[] = [];
  const state = {
    hdAuthDirty: true,
    hdAnonDirty: false,
    hdAnonFirstSessionDirty: false,
    anonMasterFetches: 0,
    pbpSeq: 11,
    pbpRequests: [] as number[],
    archiveRequests: 0,
  };

  const widths = { 480: 852, 720: 1280, 1080: 1920 };
  const pbpMaster = [
    '#EXTM3U',
    ...heights.flatMap((height) => [
      `#EXT-X-STREAM-INF:RESOLUTION=${widths[height]}x${height},CODECS="avc1.4d40",FRAME-RATE=60`,
      `${cdn}pbp${height}.m3u8`,
    ]),
  ].join('\n');

  const fetch = filterPlaylists(
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const reqHeaders = (init?.headers ?? {}) as Record<string, string>;
        if (typeof body.query === 'string' && body.query.includes('videos(')) {
          state.archiveRequests++;
          return Response.json({
            data: { user: { videos: { edges: [{ node: { id: '777', status: 'RECORDING' } }] } } },
          });
        }
        if (body.variables?.isVod) {
          return Response.json({
            data: { videoPlaybackAccessToken: { value: 'vodtok', signature: 'vodsig' } },
          });
        }
        const isAnon = !reqHeaders.Authorization;
        if (isAnon) anonGqlHeaders.push({ ...reqHeaders });
        return Response.json({
          data: {
            streamPlaybackAccessToken: {
              value: JSON.stringify({ player_type: body.variables?.playerType }),
              signature: `sig-${body.variables?.playerType}-${isAnon ? 'anon' : 'auth'}`,
            },
          },
        });
      }

      if (url.hostname === 'usher.ttvnw.net') {
        if (url.pathname.startsWith('/vod/')) return new Response(playlist('archive'));
        const sig = url.searchParams.get('sig') ?? '';
        if (sig.includes('picture-by-picture')) return new Response(pbpMaster);
        if (sig.endsWith('-anon')) {
          state.anonMasterFetches++;
          return new Response(playlist(`hd-anon-${state.anonMasterFetches}`));
        }
        if (sig.endsWith('-auth')) return new Response(playlist('hd-auth'));
        return new Response(playlist('native'));
      }

      if (url.href.startsWith(media)) return new Response(ad(10));
      if (url.href.startsWith(cdn + 'hd-auth')) {
        return new Response(state.hdAuthDirty ? ad(10) : windowAt(14));
      }
      if (url.href.startsWith(cdn + 'hd-anon-')) {
        if (state.hdAnonFirstSessionDirty && url.href.startsWith(cdn + 'hd-anon-1')) {
          return new Response(ad(10));
        }
        return new Response(state.hdAnonDirty ? ad(10) : windowAt(10));
      }
      const pbp = /\/pbp(\d+)\.m3u8$/.exec(url.pathname);
      if (pbp) {
        state.pbpRequests.push(Number(pbp[1]));
        return new Response(windowAt(state.pbpSeq));
      }
      if (url.href.startsWith(cdn + 'archive')) {
        return new Response(
          '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts',
        );
      }
      return new Response('not found', { status: 404 });
    },
    {
      getGqlHeaders: () => ({
        Authorization: 'OAuth user-session',
        'X-Device-Id': 'dev-123',
        'Client-Session-Id': 'sess-456',
        'Client-Integrity': 'integrity-789',
      }),
      candidates: [
        { id: 'site@android', playerType: 'site', platform: 'android', hd: true },
        {
          id: 'site@android:anon',
          playerType: 'site',
          platform: 'android',
          anonymous: true,
          hd: true,
        },
        {
          id: 'picture-by-picture@web',
          playerType: 'picture-by-picture',
          platform: 'web',
          hd: false,
        },
      ],
      onActivity: (event) => events.push(event),
    },
  );

  return { fetch, state, events, anonGqlHeaders, poll: async () => (await fetch(media)).text() };
}

for (const height of [1080, 720] as const) {
  test(`keeps the ${height}p picture-by-picture rendition when the master also offers 480p`, async (t) => {
    const now = t.mock.method(Date, 'now', () => 20_000);
    const { fetch, state, events, poll } = pictureByPictureFixture(
      height === 1080 ? [480, 720, 1080] : [480, 720],
    );
    state.hdAnonDirty = true;
    await fetch(master);
    assert.equal(await poll(), windowAt(11));
    assert.equal(events.at(-1)?.source, 'backup');
    assert.equal(events.at(-1)?.quality, 'HD');

    now.mock.mockImplementation(() => 31_000);
    state.pbpSeq++;
    assert.equal(await poll(), windowAt(12));
    assert.deepEqual(state.pbpRequests, [height, height]);
    assert.equal(events.at(-1)?.quality, 'HD');
    assert.equal(state.archiveRequests, 0);
  });
}

test('retries a stale anonymous session before using picture-by-picture', async () => {
  const { fetch, state, events, anonGqlHeaders, poll } = pictureByPictureFixture([480, 1080]);
  await fetch(master);
  await Promise.resolve();
  state.hdAnonFirstSessionDirty = true;

  assert.equal(await poll(), windowAt(10));
  assert.deepEqual(state.pbpRequests, []);
  assert.equal(events.at(-1)?.quality, 'HD');
  assert.ok(state.anonMasterFetches >= 2);
  assert.ok(anonGqlHeaders.length > 0);
  for (const h of anonGqlHeaders) {
    assert.equal(h.Authorization, undefined);
    assert.equal(h['X-Device-Id'], undefined);
    assert.equal(h['Client-Session-Id'], undefined);
    assert.equal(h['Client-Integrity'], undefined);
  }
});

test('uses a 480p-only live fallback ahead of the archive and returns to HD when clean', async (t) => {
  const now = t.mock.method(Date, 'now', () => 20_000);
  const { fetch, state, events, poll } = pictureByPictureFixture([480]);
  await fetch(master);
  assert.equal(await poll(), windowAt(10));
  assert.equal(events.at(-1)?.quality, 'HD');

  state.hdAnonDirty = true;
  assert.equal(await poll(), windowAt(11));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, '480p');

  now.mock.mockImplementation(() => 30_500);
  state.pbpSeq = 12;
  assert.equal(await poll(), windowAt(12));
  assert.deepEqual(state.pbpRequests, [480, 480]);
  assert.equal(state.archiveRequests, 0);
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, '480p');

  now.mock.mockImplementation(() => 41_000);
  state.pbpSeq = 13;
  state.hdAuthDirty = false;
  const next = await poll();
  // Let the non-blocking background HD probe finish before the next playlist poll.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const upgraded = events.at(-1)?.quality === 'HD' ? next : await poll();
  assert.equal(upgraded, windowAt(14));
  assert.equal(events.at(-1)?.source, 'backup');
  assert.equal(events.at(-1)?.quality, 'HD');
});

test('non-stitched active ad markers over live video strip cleanly and emit HD blocking activity', async (t) => {
  const now = t.mock.method(Date, 'now', () => 30_000);
  const { fetch, state, events, poll } = fixture();
  await fetch(master);
  await poll();

  state.native =
    '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:20\n#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-maf-ad",SCTE35-OUT=0x01\n#EXTINF:2,live\nhttps://test.ttvnw.net/20.ts';
  const cleaned = await poll();
  assert.ok(!cleaned.includes('twitch-maf-ad'));
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.source, 'csai');
  assert.equal(events.at(-1)?.quality, 'HD');

  // Lone CUE-IN after break clears back to idle once clean polls pass.
  for (let i = 1; i <= 3; i++) {
    now.mock.mockImplementation(() => 30_000 + i * 2500);
    state.native = windowAt(20 + i);
    await poll();
  }
  assert.equal(events.at(-1)?.state, 'idle');
});

test('reports the time left in an ad break from Twitch pod metadata', async () => {
  const at = (sec: number) => new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString();
  const pod = (position: number, start: number, filled: number) =>
    `#EXT-X-DATERANGE:ID="stitched-ad-${start}",CLASS="twitch-stitched-ad",START-DATE="${at(start)}",DURATION=30.235,` +
    `X-TV-TWITCH-AD-POD-FILLED-DURATION="${filled}",X-TV-TWITCH-AD-POD-POSITION="${position}"`;
  const segment = (start: number, title: string) =>
    `#EXT-X-PROGRAM-DATE-TIME:${at(start)}\n#EXTINF:2.000,${title}\nhttps://a.ttvnw.net/${start}.ts`;
  const left = (...lines: string[]) => detectAds(['#EXTM3U', ...lines].join('\n')).remainingSec;

  // Announced ahead of the first ad segment, then counted against the playlist's newest segment.
  assert.equal(left(segment(96, 'live'), pod(0, 100, 180)), 182);
  assert.equal(left(pod(0, 100, 180), segment(100, 'Amazon|1')), 178);
  // Later ads repeat the pod length and must not extend it.
  assert.equal(left(pod(0, 100, 180), pod(1, 130, 180), segment(130, 'Amazon|2')), 148);
  // A chained pod does extend it, and a finished one reports nothing.
  assert.equal(left(pod(0, 100, 30), pod(0, 130, 60), segment(130, 'Amazon|2')), 58);
  assert.equal(left(pod(0, 100, 30), segment(130, 'live')), undefined);
  assert.equal(
    left(
      `#EXT-X-DATERANGE:ID="slot",CLASS="twitch-maf-ad",START-DATE="${at(100)}",PLANNED-DURATION=60.000`,
      segment(100, 'live'),
    ),
    58,
  );
  // Without pod metadata or segment times the length is unknown.
  assert.equal(detectAds(ad(20)).remainingSec, undefined);
  assert.equal(left(pod(0, 100, 180), '#EXTINF:2,Amazon|1\nhttps://a.ttvnw.net/1.ts'), undefined);

  const { fetch, state, events, poll } = fixture();
  await (await fetch(master)).text();
  state.native = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:20',
    pod(0, 100, 180),
    segment(100, 'Amazon|1'),
  ].join('\n');
  await poll();
  assert.equal(events.at(-1)?.state, 'blocking');
  assert.equal(events.at(-1)?.remainingSec, 178);
  assert.equal(isActivity(events.at(-1)), true);
  assert.equal(isActivity({ id: 'demo', state: 'blocking', remainingSec: Number.NaN }), false);
  assert.equal(isActivity({ id: 'demo', state: 'blocking', remainingSec: '178' }), false);
});

test('parseCommercialEvent extracts Hermes/PubSub ad break durations and ignores unrelated messages', () => {
  assert.equal(isHermesHost('wss://hermes.twitch.tv/v1?clientId=abc'), true);
  assert.equal(isHermesHost('wss://irc-ws.chat.twitch.tv/'), false);

  const hermes = JSON.stringify({
    type: 'notification',
    notification: {
      subscription: { id: 'sub-1' },
      type: 'pubsub',
      pubsub: JSON.stringify({ type: 'commercial', length: 180, scheduled: true }),
    },
  });
  assert.deepEqual(parseCommercialEvent(hermes), { durationSec: 180, subscriptionId: 'sub-1' });

  const clamped = JSON.stringify({ type: 'commercial', length: 999 });
  assert.deepEqual(parseCommercialEvent(clamped), { durationSec: 300 });

  assert.equal(
    parseCommercialEvent(
      JSON.stringify({
        type: 'notification',
        notification: { pubsub: '{"type":"viewcount","viewers":100}' },
      }),
    ),
    undefined,
  );
  assert.equal(parseCommercialEvent('not-json'), undefined);
});

test('inspectGqlResponse extracts subscription status, display name, and trusted avatars from GQL payloads', () => {
  const silentAvatar =
    'https://static-cdn.jtvnw.net/user-default-pictures-uv/silent-profile_image-70x70.png';
  const batch = [
    {
      data: {
        user: {
          login: 'silent',
          displayName: 'Silent',
          profileImageURL: silentAvatar,
          self: { subscriptionBenefit: { id: 'sub-1', tier: '1000' } },
        },
      },
    },
    {
      data: {
        streamPlaybackAccessToken: {
          value: JSON.stringify({ channel: 'turbo_chan', hide_ads: true }),
          signature: 'sig',
        },
      },
    },
    {
      data: {
        streamPlaybackAccessToken: {
          value: JSON.stringify({ channel: 'silent', hide_ads: false }),
          signature: 'sig',
        },
      },
    },
    {
      data: {
        user: {
          login: 'unsubbed',
          displayName: 'Unsubbed',
          profileImageURL: 'https://evil.example/avatar.png',
          self: { subscriptionBenefit: null },
        },
      },
    },
  ];

  assert.deepEqual(inspectGqlResponse(batch), [
    { channel: 'silent', avatar: silentAvatar, displayName: 'Silent', subscribed: true },
    { channel: 'turbo_chan', subscribed: true },
    { channel: 'unsubbed', displayName: 'Unsubbed', subscribed: false },
  ]);
  // A token with hide_ads: false alone must not mark a channel as unsubscribed.
  assert.deepEqual(
    inspectGqlResponse({
      data: {
        streamPlaybackAccessToken: {
          value: JSON.stringify({ channel: 'silent', hide_ads: false }),
          signature: 'sig',
        },
      },
    }),
    [],
  );
});

test('fetchTwitchChannelProfile fetches trusted avatar and display name from public GQL', async () => {
  const avatar = 'https://static-cdn.jtvnw.net/jtv_user_pictures/silent-profile_image-70x70.png';
  const profile = await fetchTwitchChannelProfile(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
    assert.ok(body.query?.includes('user(login: "silent")'));
    assert.equal(init?.credentials, 'omit');
    return new Response(
      JSON.stringify({ data: { user: { displayName: 'Silent', profileImageURL: avatar } } }),
      { status: 200 },
    );
  }, 'Silent');
  assert.deepEqual(profile, { avatar, displayName: 'Silent' });

  const untrusted = await fetchTwitchChannelProfile(
    async () =>
      new Response(
        JSON.stringify({
          data: {
            user: { displayName: 'Bad', profileImageURL: 'https://evil.example/avatar.png' },
          },
        }),
        { status: 200 },
      ),
    'bad',
  );
  assert.deepEqual(untrusted, { displayName: 'Bad' });
});

test('blankAdSegments trims stale leading prerolls, strips EXT-X-START, and serves format-matched blanks', async () => {
  const base = 'https://use12.playlist.ttvnw.net/v1/playlist/demo.m3u8';
  const transition = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-START:TIME-OFFSET=0.000',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad"',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.000,Amazon|ad1',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/ad1.ts',
    '#EXTINF:2.000,Amazon|ad2',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/ad2.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.000,live',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live0.ts',
    '#EXTINF:2.000,live',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live1.ts',
  ].join('\n');

  const detected = detectAds(transition);
  assert.equal(detected.kind, 'ssai');
  assert.equal(detected.trailingLiveOnly, true);
  assert.equal(detected.liveSegments, 2);

  const blanks: string[] = [];
  const trimmed = blankAdSegments(transition, base, (uri) => blanks.push(uri));
  assert.deepEqual(blanks, []);
  assert.equal(trimmed.includes('ad1.ts'), false);
  assert.equal(trimmed.includes('ad2.ts'), false);
  assert.equal(trimmed.includes('#EXT-X-START:'), false);
  assert.equal(trimmed.includes('#EXT-X-MEDIA-SEQUENCE:2'), true);
  assert.equal(trimmed.includes('#EXT-X-DISCONTINUITY-SEQUENCE:1'), true);
  assert.equal(trimmed.includes('live0.ts'), true);
  assert.equal(trimmed.includes('live1.ts'), true);

  const tsBlank = blankSegmentResponse(
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/CuIC_extensionless_token',
  );
  assert.equal(tsBlank.headers.get('content-type'), 'video/mp2t');
  const tsBytes = new Uint8Array(await tsBlank.arrayBuffer());
  assert.equal(tsBytes.length, 376);
  assert.equal(tsBytes[0], 0x47);
  assert.equal(tsBytes[188], 0x47);

  const mp4Blank = blankSegmentResponse('https://cdn.cloudfront.hls.ttvnw.net/v1/segment/ad1.m4s');
  assert.equal(mp4Blank.headers.get('content-type'), 'video/mp4');

  const mappedFormats: Array<[string, string | undefined]> = [];
  const mappedAd = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-MAP:URI="https://cdn.cloudfront.hls.ttvnw.net/v1/segment/init_token"',
    '#EXTINF:2.000,Amazon|ad1',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/frag_token',
  ].join('\n');
  blankAdSegments(mappedAd, base, (uri, fmt) => mappedFormats.push([uri, fmt]));
  assert.deepEqual(mappedFormats, [
    ['https://cdn.cloudfront.hls.ttvnw.net/v1/segment/frag_token', 'mp4'],
    ['https://cdn.cloudfront.hls.ttvnw.net/v1/segment/init_token', 'mp4'],
  ]);

  const strippedHeaders = headersWithoutDeviceId('https://gql.twitch.tv/gql', {
    headers: {
      Authorization: 'OAuth tok',
      'X-Device-Id': 'dev-1',
      'Client-Session-Id': 'sess-1',
    },
  });
  assert.equal(strippedHeaders.get('authorization'), 'OAuth tok');
  assert.equal(strippedHeaders.get('x-device-id'), null);
  assert.equal(strippedHeaders.get('client-session-id'), null);
});

test('backup probe wave resolves immediately when a full-target HD candidate wins and aborts slow siblings', async () => {
  const fastMaster = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,FRAME-RATE=60.0,CODECS="avc1.64002a,mp4a.40.2"',
    'https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/fast1080.m3u8',
  ].join('\n');
  const cleanMedia = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXTINF:2.000,live',
    'https://cdn.cloudfront.hls.ttvnw.net/v1/segment/live10.ts',
  ].join('\n');

  let slowAborted = false;
  const request: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://gql.twitch.tv/gql') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        variables?: { playerType?: string };
      };
      if (body.variables?.playerType === 'slow-hd') {
        await new Promise<void>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('should have aborted')), 2_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              slowAborted = true;
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      }
      return new Response(
        JSON.stringify({
          data: { streamPlaybackAccessToken: { value: 'fast-tok', signature: 'fast-sig' } },
        }),
        { status: 200 },
      );
    }
    if (url.startsWith('https://usher.ttvnw.net/')) {
      return new Response(fastMaster, { status: 200 });
    }
    return new Response(cleanMedia, { status: 200 });
  };

  const pool = createBackupPool({
    request,
    channel: 'demo',
    getHeaders: () => ({}),
    candidates: [
      { id: 'fast@web', playerType: 'embed', platform: 'web', hd: true },
      { id: 'slow@web', playerType: 'slow-hd', platform: 'web', hd: true },
    ],
  });

  const startedAt = performance.now();
  const winner = await pool.fetchCleanBackup(
    {
      url: 'https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/native.m3u8',
      codec: 'avc',
      height: 1080,
      fps: 60,
      group: '1080p60',
    },
    undefined,
    { tier: 'hd' },
  );
  const elapsedMs = performance.now() - startedAt;

  assert.equal(winner?.candidateId, 'fast@web');
  assert.equal(slowAborted, true);
  assert.ok(elapsedMs < 500, `expected early wave exit, took ${elapsedMs}ms`);
});

test('keeps 4s-segment HD backups active past 4.5s, aligns discontinuity-sequence across breaks, and rotates off dirty pinned backups without retrying them', async (t) => {
  const now = t.mock.method(Date, 'now', () => 50_000);
  const backupCalls: string[] = [];
  const state = {
    native: [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:100',
      '#EXT-X-TWITCH-LIVE-SEQUENCE:100',
      '#EXTINF:4.167,live',
      'https://test.ttvnw.net/100.ts',
    ].join('\n'),
    b1Seq: 101,
    b1Dirty: false,
    b2Seq: 102,
  };

  const makeLongWindow = (seq: number, live = seq, dseq?: number) =>
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      `#EXT-X-MEDIA-SEQUENCE:${seq}`,
      ...(dseq !== undefined ? [`#EXT-X-DISCONTINUITY-SEQUENCE:${dseq}`] : []),
      `#EXT-X-TWITCH-LIVE-SEQUENCE:${live}`,
      '#EXTINF:4.167,live',
      `https://test.ttvnw.net/${live}.ts`,
    ].join('\n');

  const fetch = filterPlaylists(
    async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'gql.twitch.tv') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({
          data: {
            streamPlaybackAccessToken: {
              value: JSON.stringify({ player_type: body.variables?.playerType }),
              signature: `sig-${body.variables?.playerType}-${body.variables?.platform}`,
            },
          },
        });
      }
      if (url.hostname === 'usher.ttvnw.net') {
        const sig = url.searchParams.get('sig') ?? '';
        if (sig.includes('embed')) return new Response(playlist('b1'));
        if (sig.includes('ps4')) return new Response(playlist('b2'));
        return new Response(playlist('native'));
      }
      if (url.href.startsWith(media)) return new Response(state.native);
      if (url.href.startsWith(cdn + 'b1')) {
        backupCalls.push('b1');
        return new Response(state.b1Dirty ? ad(state.b1Seq) : makeLongWindow(state.b1Seq));
      }
      if (url.href.startsWith(cdn + 'b2')) {
        backupCalls.push('b2');
        return new Response(makeLongWindow(state.b2Seq));
      }
      return new Response('not found', { status: 404 });
    },
    {
      candidates: [
        { id: 'embed@web', playerType: 'embed', platform: 'web', hd: true },
        { id: 'site@ps4', playerType: 'site', platform: 'ps4', hd: true },
      ],
    },
  );

  const poll = async () => (await fetch(media)).text();
  await fetch(master);
  assert.equal(await poll(), state.native);

  // Mid-roll #1 starts -> switches to b1 (4.167s segments, TARGETDURATION:6).
  state.native = ad(101);
  const firstBackup = await poll();
  assert.ok(firstBackup.includes('101.ts'));

  // 5.5s later (past the old 4.5s hardcoded cutoff, still within TARGETDURATION:6 + 2.5s),
  // b1 is still healthy on the same segment and must NOT fail over to b2.
  now.mock.mockImplementation(() => 55_500);
  backupCalls.length = 0;
  const stillB1 = await poll();
  assert.ok(stillB1.includes('101.ts'));
  assert.deepEqual(backupCalls, ['b1']);

  // Now b1 turns dirty mid-break -> pollVariant invalidates b1 immediately and failover
  // rotates straight to b2 without re-fetching b1 again in the same poll.
  now.mock.mockImplementation(() => 57_500);
  state.b1Dirty = true;
  backupCalls.length = 0;
  const rotated = await poll();
  assert.ok(rotated.includes('102.ts'));
  assert.deepEqual(backupCalls, ['b1', 'b2']);

  // Break ends: native playlist now carries #EXT-X-DISCONTINUITY-SEQUENCE:2 from the ad break.
  // alignLive keeps discontinuity-sequence at 0 so IVS never sees a 0 -> 2 jump or 2 -> 0 drop.
  now.mock.mockImplementation(() => 64_500);
  state.native = makeLongWindow(118, 103, 2);
  const postBreak = await poll();
  assert.ok(postBreak.includes('#EXT-X-MEDIA-SEQUENCE:103'));
  assert.equal(postBreak.includes('#EXT-X-DISCONTINUITY-SEQUENCE:'), false);
});
