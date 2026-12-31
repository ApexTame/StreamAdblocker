import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { mockBridge } from './browser.ts';

for (const site of ['twitch', 'kick'] as const) {
  test(`${site} loads missing profiles only for the popup and keeps counters current`, async (t) => {
    const twitch = site === 'twitch';
    const origin = twitch ? 'https://www.twitch.tv' : 'https://kick.com';
    const avatar = twitch
      ? 'https://static-cdn.jtvnw.net/jtv_user_pictures/demo.png'
      : 'https://files.kick.com/images/user/1/profile_image/demo.webp';
    const { location, read, post, messages } = mockBridge(t, origin + '/demo');
    const requests: ((response: Response) => void)[] = [];
    t.mock.method(globalThis, 'fetch', () => new Promise<Response>((done) => requests.push(done)));
    if (twitch) await import('../src/platforms/Twitch/content/bridge.ts');
    else await import('../src/platforms/Kick/content/bridge.ts');
    await setImmediate();
    window.dispatchEvent(new Event('pageshow'));
    const navigate = (channel: string) => {
      location.pathname = '/' + channel;
      window.dispatchEvent(new Event('popstate'));
    };
    const block = (id: string) =>
      post({ [site + 'AdblockerActivity']: { id, state: 'blocking', savedSec: 2 } });

    block('demo');
    assert.equal((await read({ badgeOnly: true })).blocked, 1);
    assert.equal(requests.length, 0);
    post({ [site + 'AdblockerProfile']: { channel: 'demo', avatar, displayName: 'Demo' } });
    assert.equal((await read({ quick: true })).avatar, avatar);
    navigate('next');
    block('next');
    assert.equal(requests.length, 0);

    const quick = await read({ quick: true });
    assert.equal(quick.profilePending, true);
    assert.equal(quick.avatar, undefined);
    assert.equal(quick.blocked, 1);
    const full = read();
    navigate('last');
    assert.equal(requests.length, 1);
    requests[0]!(
      Response.json(
        twitch
          ? { data: { user: { displayName: 'Next', profileImageURL: avatar } } }
          : { id: 1, user_id: 2, slug: 'next', user: { username: 'Next', profile_pic: avatar } },
      ),
    );
    const latest = await full;
    assert.equal(latest.avatar, undefined);
    assert.equal(latest.blocked, 0);
    assert.equal(requests.length, 1);
    navigate('next');
    assert.equal((await read({ quick: true })).avatar, avatar);
    assert.equal(requests.length, 1);

    if (!twitch) return;
    // An avatar alone cannot identify a localized subscription heading.
    let heading = '日本語';
    let button = 'manage-sub-button';
    t.mock.method(document, 'querySelector', (selector: string) => {
      if (selector.includes('channel-info-content')) return { textContent: heading };
      return selector.includes(`[data-a-target="${button}"]`) ? {} : null;
    });
    post({ twitchAdblockerProfile: { channel: 'localized', avatar } });
    navigate('localized');
    assert.equal(requests.length, 2);
    requests[1]!(Response.json({ data: { user: { displayName: heading } } }));
    await setImmediate();
    assert.deepEqual(messages.at(-1), {
      type: 'badge',
      blocked: 0,
      delta: 0,
      state: 'subscribed',
      subscribed: true,
    });
    const subscribed = messages.at(-1);
    heading = 'Other';
    button = 'subscribe-button';
    navigate('other');
    assert.partialDeepStrictEqual(await read({ badgeOnly: true }), { subscribed: false });
    button = 'resub-button';
    assert.partialDeepStrictEqual(await read({ badgeOnly: true }), { subscribed: true });
    assert.equal(requests.length, 2);
    assert.deepEqual(messages.at(-1), subscribed);

    // Twitch can send the display name while the public lookup is still waiting.
    heading = '日本語';
    navigate('waiting');
    assert.equal(requests.length, 3);
    assert.deepEqual(messages.at(-1), {
      type: 'badge',
      blocked: 0,
      delta: 0,
      state: 'ready',
      subscribed: false,
    });
    post({ twitchAdblockerProfile: { channel: 'waiting', displayName: heading } });
    assert.deepEqual(messages.at(-1), subscribed);
    requests[2]!(Response.error());
    await setImmediate();
  });
}

for (const site of ['youtube', 'peacock'] as const) {
  test(`${site} badge restores follow navigation without reading popup profiles`, async (t) => {
    const youtube = site === 'youtube';
    const url = youtube
      ? 'https://www.youtube.com/watch?v=fixture'
      : 'https://www.peacocktv.com/watch/playback/vod/fixture';
    const avatar = youtube
      ? 'https://yt3.googleusercontent.com/demo'
      : 'https://imageservice.disco.peacocktv.com/demo';
    const creatorId = 'UC' + 'a'.repeat(22);
    const { location, post, read, messages } = mockBridge(t, url, {
      youtube: { whitelist: [creatorId] },
    });
    if (youtube) await import('../src/platforms/YouTube/content/bridge.ts');
    else await import('../src/platforms/Peacock/content/bridge.ts');
    await setImmediate();

    const source = youtube ? 'video' : 'vod';
    post({
      [site + 'AdblockerActivity']: { id: 'fixture', state: 'blocking', source, savedSec: 5 },
      path: location.pathname,
    });
    if (youtube) post({ youtubeAdblockerProfile: { id: 'fixture', creatorId } });

    const title = t.mock.fn(() => 'Demo');
    Object.defineProperty(document, 'title', { get: title });
    const single = t.mock.method(document, 'querySelector');
    const image = { src: avatar };
    const tags = t.mock.fn((tag: string) => {
      if (tag === 'link') {
        return location.pathname === '/@another'
          ? [{ matches: () => true, closest: () => null, getAttribute: () => 'Previous' }]
          : [];
      }
      return {
        item: (i: number) =>
          tag === 'yt-decorated-avatar-view-model' && i === 0
            ? { closest: () => null, querySelectorAll: () => [image] }
            : null,
      };
    });
    if (youtube) Object.assign(document, { getElementsByTagName: tags });
    const all = t.mock.method(document, 'querySelectorAll', (selector: string) => {
      if (!youtube) return [image];
      // Missing owners must not cause a full-document descendant search.
      assert.match(selector, /^#[\w-]+$/);
      return {
        item(index: number) {
          if (location.pathname !== '/@second' || selector !== '#owner' || index > 1) return null;
          return {
            closest: (query: string) => (index === 0 && query === '[hidden]' ? {} : null),
            querySelectorAll: () => [
              {
                textContent: index === 0 ? 'Previous' : 'Second',
                src: avatar + index,
              },
            ],
          };
        },
      };
    });
    const badge = await read({ badgeOnly: true });
    assert.equal(tags.mock.callCount(), 0);
    assert.equal(single.mock.callCount() + all.mock.callCount() + title.mock.callCount(), 0);
    assert.deepEqual(badge, {
      channel: 'fixture',
      state: 'blocking',
      blocked: 1,
      savedSec: 5,
      kinds: { [source]: 1 },
      adPlaying: false,
      ...(youtube ? { creatorId } : {}),
    });
    for (const quick of [true, false]) {
      assert.deepEqual(await read({ quick }), { ...badge, avatar, displayName: 'Demo' });
    }
    if (youtube) {
      assert.equal(single.mock.callCount(), 0);
      image.src = 'https://example.org/untrusted';
      assert.equal((await read()).avatar, undefined);
      image.src = avatar + '-updated';
      assert.equal((await read()).avatar, image.src);
    }

    // A badge request can arrive before the page announces the navigation.
    location.href = url.replace('fixture', 'second');
    const next = await read({ badgeOnly: true });
    assert.equal(next.blocked, 0);
    assert.equal(next.creatorId, undefined);
    if (youtube) {
      location.href = 'https://www.youtube.com/@second';
      assert.partialDeepStrictEqual(await read(), { displayName: 'Second', avatar: avatar + '1' });
      location.href = 'https://www.youtube.com/@another';
      title.mock.mockImplementation(() => 'Another - YouTube');
      assert.equal((await read()).displayName, 'Another');
      assert.deepEqual(messages.filter((message) => message.type === 'channelRequests').slice(-2), [
        { type: 'channelRequests', allowed: true },
        { type: 'channelRequests', allowed: false },
      ]);
    }
  });
}
