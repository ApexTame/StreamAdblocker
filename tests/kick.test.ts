import assert from 'node:assert/strict';
import test from 'node:test';
import { extractKickChannelProfile } from '../src/api/Kick/channel.ts';
import { createLiveAdSource } from '../src/api/Kick/liveSource.ts';
import { createVodAdSource, inspectVodAdSegments } from '../src/api/Kick/vodSource.ts';
import {
  getKickRoute,
  isKickUrl,
  isTrustedKickAvatarUrl,
  kickChannelFromUrl,
  normalizeKickChannelSlug,
  resolveKickAvatarUrl,
} from '../src/platforms/Kick/channel.ts';
import { isKickPlaybackEndpoint } from '../src/platforms/Kick/playback/playbackInterceptor.ts';
import { rewriteKickAds } from '../src/platforms/Kick/playback/playlist.ts';
import { KICK_AD_DOMAINS } from '../src/platforms/Kick/playback/types.ts';

test('Kick route, URL, and avatar validation match live channels, VODs, and trusted hosts', () => {
  assert.equal(isKickUrl('https://kick.com/streamer'), true);
  assert.equal(isKickUrl('https://www.twitch.tv/streamer'), false);
  assert.equal(kickChannelFromUrl('https://kick.com/Streamer_1'), 'streamer_1');
  assert.equal(kickChannelFromUrl('https://kick.com/Streamer_1/videos/abc-123'), 'streamer_1');
  assert.equal(kickChannelFromUrl('https://kick.com/browse'), undefined);
  assert.deepEqual(getKickRoute('/streamer/videos/vid-9'), {
    kind: 'vod',
    channelSlug: 'streamer',
    videoId: 'vid-9',
  });
  assert.equal(normalizeKickChannelSlug('https://kick.com/@Demo-One/extra'), 'demo-one');
  assert.equal(
    isTrustedKickAvatarUrl('https://files.kick.com/images/user/1/profile_image.webp'),
    true,
  );
  assert.equal(isTrustedKickAvatarUrl('https://evil.example/avatar.png'), false);
  assert.equal(
    resolveKickAvatarUrl('/img/default-profile-pictures/default-avatar-2.webp'),
    'https://kick.com/img/default-profile-pictures/default-avatar-2.webp',
  );
  assert.equal(
    resolveKickAvatarUrl('//files.kick.com/images/user/1/profile_image.webp'),
    'https://files.kick.com/images/user/1/profile_image.webp',
  );
  assert.equal(resolveKickAvatarUrl('https://evil.example/avatar.png'), undefined);
  assert.deepEqual(
    extractKickChannelProfile({
      slug: 'demo_one',
      user: {
        username: 'DemoOne',
        profile_pic: 'https://files.kick.com/images/user/1/profile_image/a.webp',
      },
    }),
    {
      channel: 'demo_one',
      displayName: 'DemoOne',
      avatar: 'https://files.kick.com/images/user/1/profile_image/a.webp',
    },
  );
  assert.deepEqual(
    extractKickChannelProfile(
      { data: { profile_picture: '/img/default-profile-pictures/default-avatar-1.webp' } },
      'demo_two',
    ),
    {
      channel: 'demo_two',
      avatar: 'https://kick.com/img/default-profile-pictures/default-avatar-1.webp',
    },
  );
  assert.equal(
    isKickPlaybackEndpoint(new URL('https://web.kick.com/api/v1/stream/42/playback')),
    true,
  );
  assert.equal(isKickPlaybackEndpoint(new URL('https://kick.com/api/v2/channels/demo')), false);
});

test('rewriteKickAds trims leading VOD pre-roll segments and adjusts HLS sequence counters', () => {
  const source = 'https://stream.kick.com/ivs/v1/123/media/hls/1080p.m3u8';
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:5.0,',
    'https://pubads.g.doubleclick.net/ad/seg1.ts',
    '#EXTINF:4.0,',
    'https://stream.kick.com/ivs/v1/123/media/hls/seg0.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const result = rewriteKickAds(playlist, source, KICK_AD_DOMAINS);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0]?.id, 'pubads.g.doubleclick.net/ad/seg1.ts');
  assert.ok(!result.playlist.includes('doubleclick.net'));
  assert.ok(result.playlist.includes('#EXT-X-MEDIA-SEQUENCE:1'));
  assert.ok(result.playlist.includes('#EXT-X-DISCONTINUITY-SEQUENCE:1'));
  assert.ok(result.playlist.includes('seg0.ts'));

  const preserved = rewriteKickAds(playlist, source, KICK_AD_DOMAINS, true);
  assert.deepEqual(preserved.segments, []);
  assert.ok(preserved.playlist.includes('#EXT-X-MEDIA-SEQUENCE:0'));
  assert.ok(preserved.playlist.includes('#EXT-X-GAP\nhttps://pubads.g.doubleclick.net/ad/seg1.ts'));
  assert.ok(preserved.playlist.includes('seg0.ts'));
});

test('rewriteKickAds marks mid-roll ad segments with #EXT-X-GAP and version 8', () => {
  const source = 'https://stream.kick.com/ivs/v1/123/media/hls/1080p.m3u8';
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXTINF:4.0,',
    'https://stream.kick.com/ivs/v1/123/media/hls/seg0.ts',
    '#EXTINF:6.0,',
    'https://imasdk.googleapis.com/ad/midroll.ts',
    '#EXTINF:4.0,',
    'https://stream.kick.com/ivs/v1/123/media/hls/seg1.ts',
  ].join('\n');

  const result = rewriteKickAds(playlist, source, KICK_AD_DOMAINS);
  assert.equal(result.segments.length, 1);
  assert.ok(result.playlist.includes('#EXT-X-VERSION:8'));
  assert.ok(result.playlist.includes('#EXT-X-GAP\nhttps://imasdk.googleapis.com/ad/midroll.ts'));
});

test('rewriteKickAds leaves a playlist that names no ad host without parsing its URLs', (t) => {
  const source = 'https://stream.kick.com/ivs/v1/123/media/hls/1080p60/playlist.m3u8';
  const segments = Array.from({ length: 50 }, (_, index) => `#EXTINF:12.5,\n${index}.ts`);
  const playlist = ['#EXTM3U', ...segments, '#EXT-X-ENDLIST'].join('\n');
  const parse = t.mock.method(globalThis, 'URL');

  const result = rewriteKickAds(playlist, source, KICK_AD_DOMAINS);
  assert.deepEqual(result, { playlist, segments: [] });
  assert.equal(parse.mock.callCount(), 0);
});

test('rewriteKickAds skips plain Kick video URLs but counts their time between ads', (t) => {
  const source = 'https://example.cloudfront.net/playlist.m3u8';
  const video = Array.from(
    { length: 50 },
    (_, i) => `#EXTINF:12.5,\r\nhttps://stream.kick.com/media/hls/${i}.ts?v=1#start`,
  );
  const playlist = [
    '#EXTM3U',
    '#EXTINF:5,',
    '/tm/pre.ts',
    '#EXT-X-DISCONTINUITY',
    ...video,
    '#EXTINF:6,',
    '/tm/mid.ts',
    ...video,
    '#EXT-X-ENDLIST',
  ].join('\r\n');
  const parse = t.mock.method(globalThis, 'URL');

  const result = rewriteKickAds(playlist, source, KICK_AD_DOMAINS);
  assert.equal(parse.mock.callCount(), 2);
  assert.deepEqual(result.segments, [
    { id: 'example.cloudfront.net/tm/pre.ts', duration: 5, offset: 0, preroll: true },
    { id: 'example.cloudfront.net/tm/mid.ts', duration: 6, offset: 630 },
  ]);
  assert.ok(result.playlist.includes('#EXT-X-DISCONTINUITY\n#EXTINF:12.5,'));
  assert.ok(result.playlist.includes('#EXT-X-GAP\n/tm/mid.ts'));
});

test('rewriteKickAds uses the actual host and path when deciding whether to trim', () => {
  const source = 'https://stream.kick.com/media/list.m3u8';
  const ad = 'https://doubleclick.net/pre.ts';
  const video = 'https://stream.kick.com/media/video';
  const playlist = (url: string) =>
    ['#EXTM3U', '#EXTINF:5,', ad, '#EXTINF:4,', url, '#EXT-X-ENDLIST'].join('\n');
  for (const suffix of ['.mp4?file=.ts', '.mp4#file.ts']) {
    const result = rewriteKickAds(playlist(video + suffix), source, KICK_AD_DOMAINS);
    assert.ok(result.playlist.includes('#EXT-X-GAP\n' + ad));
  }

  const body = playlist(video + '.ts?v=1');
  assert.ok(!rewriteKickAds(body, source, KICK_AD_DOMAINS).playlist.includes(ad));
  const invalid = rewriteKickAds(body, 'invalid', KICK_AD_DOMAINS);
  assert.deepEqual(invalid, { playlist: body, segments: [] });
  const custom = rewriteKickAds(body, source, ['kick.com']);
  assert.equal(custom.segments[0]?.id, 'stream.kick.com/media/video.ts');
});

test('rewriteKickAds finds ad hosts in every spelling the URL parser accepts', () => {
  const content = 'https://stream.kick.com/ivs/v1/123/media/hls/0.ts';
  const rewrite = (ad: string, source = content) =>
    rewriteKickAds(
      ['#EXTM3U', '#EXTINF:4,', content, '#EXTINF:6,', ad].join('\n'),
      source,
      KICK_AD_DOMAINS,
    ).segments.map((segment) => segment.id);

  for (const host of [
    'stream.kick.com@doubleclick.net',
    'DoubleClick.NET',
    'double%63lick.net',
    'double\tclick.net',
    'double\u00adclick.net',
    'doubleclick\u3002net',
    '\uff44oubleclick.net',
  ]) {
    assert.deepEqual(rewrite(`https://${host}/ad.ts`), ['doubleclick.net/ad.ts'], host);
  }

  const relativeAd = '/v1/segment/abc/production-kick-vod/0';
  for (const host of ['d1.cloudfront.net', 'D1.CloudFront.net', 'd1.cloud%66ront.net']) {
    assert.deepEqual(
      rewrite(relativeAd, `https://${host}/v1/manifest/0.m3u8`),
      [`d1.cloudfront.net${relativeAd}`],
      host,
    );
  }
});

const masterUrl = 'https://fa723fc1b171.us-west-2.playback.live-video.net/api/video/v1/demo.m3u8';
const cleanMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000\n1080p/index.m3u8';
const channel = async (playback_url = masterUrl) => ({
  id: 1,
  user_id: 2,
  slug: 'demo',
  playback_url,
  livestream: { session_title: 'Live' },
});

test('createLiveAdSource accepts only clean, trusted masters including redirects', async (t) => {
  const signal = new AbortController().signal;
  const resolve = (request: typeof fetch, url = masterUrl) =>
    createLiveAdSource(request, () => channel(url))('demo', signal);
  const live = await resolve(async () => new Response(cleanMaster));
  assert.equal(live?.address, masterUrl);
  assert.ok(live?.playlist.includes(new URL('1080p/index.m3u8', masterUrl).href));

  const dirty = cleanMaster.replace('#EXTM3U', '#EXTM3U\n#EXT-X-CUE-OUT:30');
  assert.equal(await resolve(async () => new Response(dirty)), undefined);

  const target = masterUrl + '?redirect';
  const redirected = await resolve(async () =>
    Object.defineProperty(new Response(cleanMaster), 'url', { value: target }),
  );
  assert.equal(redirected?.address, target);
  assert.equal(redirected?.verification, undefined);

  const foreign = 'https://live-video.net.example/demo.m3u8';
  const redirect = t.mock.fn(async () =>
    Object.defineProperty(new Response(cleanMaster), 'url', { value: foreign }),
  );
  assert.equal(await resolve(redirect, foreign), undefined);
  assert.equal(redirect.mock.callCount(), 0);
  assert.equal(await resolve(redirect), undefined);
  assert.equal(redirect.mock.callCount(), 1);
});

test('a rejected cached IVS address gets one fresh lookup within the original deadline', async () => {
  const fresh = masterUrl + '?fresh';
  let lookups = 0;
  const requests: string[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const resolve = createLiveAdSource(
    async (input, init) => {
      requests.push(String(input));
      signals.push(init?.signal);
      return requests.length > 1 && String(input) === masterUrl
        ? new Response(null, { status: 403 })
        : new Response(cleanMaster);
    },
    (_, signal) => {
      signals.push(signal);
      return channel(++lookups === 1 ? masterUrl : fresh);
    },
  );
  const signal = new AbortController().signal;
  assert.equal((await resolve('demo', signal))?.address, masterUrl);
  signals.length = 0;
  assert.equal((await resolve('demo', signal))?.address, fresh);
  assert.ok(signals[0]);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((deadline) => deadline === signals[0]));
  assert.equal((await resolve('demo', signal))?.address, fresh);
  assert.equal(lookups, 2);
  assert.deepEqual(requests, [masterUrl, masterUrl, fresh, fresh]);
});

test('rewriteKickAds marks CloudFront MediaTailor VOD ad segments while preserving stream.kick.com content', () => {
  const source =
    'https://d26yk4zpyhjeeq.cloudfront.net/v1/manifest/abc123/production-kick-vod/sess-1/0.m3u8';
  const ad = '../../../../segment/abc123/production-kick-vod/sess-1/0/';
  const content = 'https://stream.kick.com/0ad6/ivs/v1/1962/chan/2026/12/13/media/hls/1080p60/0.ts';
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.0,',
    ad + '0',
    '#EXTINF:2.0,',
    ad + '1',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:12.5,',
    content,
  ].join('\n');

  const result = rewriteKickAds(playlist, source, KICK_AD_DOMAINS);
  assert.equal(result.segments.length, 2);
  assert.equal(
    result.segments[0]?.id,
    'd26yk4zpyhjeeq.cloudfront.net/v1/segment/abc123/production-kick-vod/sess-1/0/0',
  );
  assert.ok(result.playlist.includes('#EXT-X-VERSION:8'));
  assert.ok(result.playlist.includes(`#EXT-X-GAP\n${ad}0`));
  assert.ok(result.playlist.includes(`#EXT-X-GAP\n${ad}1`));
  assert.ok(result.playlist.includes(`#EXTINF:12.5,\n${content}`));
});

test('createVodAdSource derives clean master.m3u8 from VOD thumbnail, DVR, or MediaTailor manifest URLs', async () => {
  const media = 'https://stream.kick.com/ivs/v1/999/2026/media/';
  const derivedMaster = media + 'hls/master.m3u8';
  const resolveVod = createVodAdSource(async (input) => {
    assert.equal(String(input), derivedMaster);
    return new Response(cleanMaster);
  });

  const signal = new AbortController().signal;
  for (const [id, playback] of Object.entries({
    thumb: { thumbnail: media + 'thumbnails/thumb0.jpg' },
    dvr: { dvr: media + 'hls/1080p60/index-dvr.m3u8' },
  })) {
    const result = await resolveVod('demo', { video_id: id }, playback, id, signal);
    assert.equal(result?.address, derivedMaster);
  }

  const manifestUrl = 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=tok';
  const variantUrl =
    'https://d26yk4zpyhjeeq.cloudfront.net/v1/manifest/abc123/production-kick-vod/sess-1/0.m3u8';
  const endedMaster = 'https://stream.kick.com/0ad6/ivs/v1/999/2026/media/hls/master.m3u8';
  const resolveEndedVod = createVodAdSource(async (input) => {
    const href = String(input);
    if (href === manifestUrl) {
      return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n${variantUrl}`);
    }
    if (href === variantUrl) {
      return new Response(
        [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXTINF:2.0,',
          '../../../../segment/abc123/production-kick-vod/sess-1/0/0',
          '#EXTINF:12.5,',
          'https://stream.kick.com/0ad6/ivs/v1/999/2026/media/hls/1080p60/0.ts',
        ].join('\n'),
      );
    }
    assert.equal(href, endedMaster);
    return new Response(cleanMaster);
  });

  const endedResult = await resolveEndedVod(
    'demo',
    { video_id: 'vid-2' },
    { thumbnail: '', vod: manifestUrl },
    'vid-2',
    signal,
  );
  assert.equal(endedResult?.address, endedMaster);
  assert.equal((await endedResult?.inspection)?.length, 1);
});

test('Kick retries a temporarily unavailable thumbnail master rediscovered in the manifest', async () => {
  const root = 'https://stream.kick.com/recording/media/';
  const master = root + 'hls/master.m3u8';
  const vod = 'https://web.kick.com/recording.m3u8';
  const playback = { thumbnail: root + 'thumbnails/cover.jpg', vod };
  for (const failure of ['http', 'network', 'encoding', 'abort']) {
    const calls: Array<[string, AbortSignal | null | undefined]> = [];
    const controller = new AbortController();
    const resolve = createVodAdSource(async (input, init) => {
      calls.push([String(input), init?.signal]);
      if (input === vod) return new Response('#EXTM3U\n#EXTINF:12,\n' + root + 'hls/0.ts');
      if (calls.length > 1) return new Response(cleanMaster);
      if (failure === 'http') return new Response(null, { status: 503 });
      if (failure === 'encoding') return new Response(new Uint8Array([0xff]));
      if (failure === 'abort') controller.abort();
      throw new TypeError('Fetch failed');
    });
    const result = await resolve('demo', { video_id: 'vid' }, playback, 'vid', controller.signal);
    assert.equal(result?.address, failure === 'abort' ? undefined : master);
    assert.deepEqual(
      calls.map(([url]) => url),
      failure === 'abort' ? [master] : [master, vod, master],
    );
    for (const [, signal] of calls) assert.equal(signal, controller.signal);
  }
});

test('Kick VOD follows trusted playlist redirects and caches only unsigned masters', async () => {
  const manifest = 'https://web.kick.com/recording.m3u8';
  const base = 'https://example.cloudfront.net/v1/manifest/abc/production-kick-vod/session/';
  const root = 'https://stream.kick.com/recording/media/hls/';
  const foreign = 'https://kick.com.example/recording.m3u8';
  const redirect = (body: string, url: string) =>
    Object.defineProperty(new Response(body), 'url', { value: url });
  for (const mode of ['manifest', 'variant', 'unsigned', 'signed', 'single']) {
    const query = mode === 'signed' ? '?v=2' : '';
    const video = '#EXTM3U\n#EXTINF:12,\n' + root + '0.ts' + query;
    const calls: string[] = [];
    const resolve = createVodAdSource(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === manifest) {
        if (mode === 'single') return new Response(video);
        return redirect(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n0.m3u8',
          mode === 'manifest' ? foreign : base + 'master.m3u8',
        );
      }
      if (url === base + '0.m3u8') return redirect(video, mode === 'variant' ? foreign : url);
      return new Response(cleanMaster);
    });
    const load = () =>
      resolve('demo', { video_id: 'vid' }, { vod: manifest }, 'vid', new AbortController().signal);
    const first = await load();
    if (mode === 'manifest' || mode === 'variant') {
      assert.equal(first, undefined);
      assert.deepEqual(calls, mode === 'manifest' ? [manifest] : [manifest, base + '0.m3u8']);
      continue;
    }
    const expected = root + 'master.m3u8' + query;
    assert.equal(first?.address, expected);
    assert.deepEqual(await first?.inspection, []);
    assert.equal((await load())?.address, expected);
    const lookup = mode === 'single' ? [manifest, expected] : [manifest, base + '0.m3u8', expected];
    assert.deepEqual(calls, mode === 'signed' ? [...lookup, ...lookup] : lookup);
  }
});

test('VOD ad counts skip the rest of a long recording but keep its leading and later ads', async (t) => {
  const manifestUrl = 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=tok';
  const ad = (name: string) => `../../../../segment/abc123/production-kick-vod/sess-1/0/${name}`;
  const video = (name: string) => `https://stream.kick.com/0ad6/ivs/v1/999/media/hls/${name}.m4s`;
  const hours = Array.from({ length: 2_000 }, (_, index) => video(String(index)));

  const parse = t.mock.method(globalThis, 'URL');

  const inspect = async (segments: string[]) => {
    const body = ['#EXTM3U', ...segments.flatMap((segment) => ['#EXTINF:4.0,', segment])];
    const variantUrl =
      'https://d26yk4zpyhjeeq.cloudfront.net/v1/manifest/abc123/production-kick-vod/sess-1/0.m3u8';
    parse.mock.resetCalls();
    const ads = await inspectVodAdSegments(
      manifestUrl,
      async (input) =>
        new Response(
          String(input) === manifestUrl
            ? `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n${variantUrl}`
            : [...body, '#EXT-X-ENDLIST'].join('\r\n'),
        ),
      new AbortController().signal,
    );
    return ads.map((segment) => [segment.id.split('/').at(-1), segment.preroll ?? false]);
  };

  const leading = [ad('a'), ad('b')];
  const prerolls = [
    ['a', true],
    ['b', true],
  ];
  assert.deepEqual(await inspect([...leading, ...hours]), prerolls);
  assert.ok(parse.mock.callCount() < 20);
  assert.deepEqual(await inspect([...leading, ...hours, ad('c'), ...hours, ad('d')]), [
    ...prerolls,
    ['c', false],
  ]);
  assert.ok(parse.mock.callCount() < 20);
  assert.deepEqual(await inspect(hours), []);
  assert.ok(parse.mock.callCount() < 20);

  // An unknown host after the video is no ad, so an ad behind it still has to be found.
  const unknown = 'https://cdn.example/0.ts';
  assert.deepEqual(await inspect([...leading, video('0'), unknown, video('1'), ad('c')]), [
    ...prerolls,
    ['c', false],
  ]);
  assert.deepEqual(await inspect(['https://pubads.g.doubleclick.net/a', unknown]), [['a', true]]);
});
