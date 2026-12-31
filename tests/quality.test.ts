import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUsherUrl } from '../src/api/Twitch/gql.ts';
import { closestVariant, variants } from '../src/platforms/Twitch/playback/hls/manifest.ts';
import { resolveMedia } from '../src/platforms/Twitch/playback/hls/rewrite.ts';

const cdn = 'https://test.playlist.ttvnw.net/';
const master = 'https://usher.ttvnw.net/channel/hls/demo.m3u8';
const target = { url: cdn + 'native.m3u8', codec: 'avc', height: 1080, fps: 60, group: 'source' };

test('generated live masters always request low latency and retain the native codec list', () => {
  for (const flags of ['', '&fast_bread=false', '&fast_bread=false&fast_bread=true']) {
    const original = master + '?supported_codecs=avc1%2Chevc&parent_domains=twitch.tv' + flags;
    const params = new URL(
      buildUsherUrl('demo', { token: 'sample', signature: 'sample' }, original),
    ).searchParams;
    assert.deepEqual(params.getAll('fast_bread'), ['true']);
    assert.equal(params.get('supported_codecs'), 'avc1,hevc');
    assert.equal(params.has('parent_domains'), false);
  }
});

test('a refreshed playlist preserves 1080p60 and the selected codec even with audio first', () => {
  const options = variants(
    [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="mp4a.40.2,hvc1.1",FRAME-RATE=60',
      cdn + 'hevc.m3u8',
      '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="avc3.4D4020,mp4a.40.2",FRAME-RATE=30',
      cdn + 'slow.m3u8',
      '#EXT-X-STREAM-INF:RESOLUTION=1920x1080,CODECS="mp4a.40.2,avc1.4D4020",FRAME-RATE=60',
      cdn + 'fast.m3u8',
    ].join('\n'),
    master,
  );
  assert.deepEqual(
    options.map(({ codec }) => codec),
    ['hevc', 'avc', 'avc'],
  );
  assert.equal(closestVariant(options, target)?.url, cdn + 'fast.m3u8');
  assert.equal(closestVariant(options, { ...target, fps: 0 })?.fps, 60);
  assert.equal(closestVariant(options.slice(0, 1), target), undefined);
});

test('incompatible video and audio-only renditions are excluded', () => {
  const options = [
    { ...target, codec: 'av01' },
    { ...target, height: 0 },
    { ...target, height: 480 },
    { ...target, height: 720 },
  ];
  assert.equal(closestVariant(options, target)?.height, 720);
  assert.equal(closestVariant(options.slice(0, 2), target), undefined);
});

test('relative media, map, low latency parts and prefetch resolve against the refreshed playlist', () => {
  const clean = '#EXTM3U\n#EXTINF:2,live\nsegment.ts';
  const resolved = [
    '#EXTM3U',
    '#EXTINF:2,live',
    cdn + 'segment.ts',
    `#EXT-X-MAP:URI="${cdn}init.mp4"`,
    `#EXT-X-PART:DURATION=0.5,URI="${cdn}part.ts"`,
    `#EXT-X-TWITCH-PREFETCH:${cdn}future.ts`,
  ].join('\n');
  assert.equal(resolveMedia(resolved.replaceAll(cdn, ''), cdn + 'source.m3u8'), resolved);
  assert.equal(resolveMedia(clean.replace('segment.ts', ''), cdn), undefined);
  assert.equal(resolveMedia(clean.replace('live', 'Amazon|ad'), cdn), undefined);
  assert.equal(resolveMedia(clean + '\n#EXT-X-GAP', cdn), undefined);
  assert.throws(() =>
    resolveMedia(clean.replace('segment.ts', 'https://other.example.org/x.ts'), cdn),
  );
});
