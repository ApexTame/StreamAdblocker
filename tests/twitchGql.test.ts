import assert from 'node:assert/strict';
import test from 'node:test';
import { installGlobals, MockXhr } from './browser.ts';

test('Twitch skips canceled queries and ignores late token bodies for Hermes', async (t) => {
  const url = 'https://gql.twitch.tv/gql';
  const token = JSON.stringify({
    operationName: 'PlaybackAccessToken',
    variables: { login: 'demo', isLive: true, playerType: 'site' },
  });
  const sent: string[] = [];
  const request: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    req.signal.throwIfAborted();
    sent.push(await req.text());
    return Response.json({});
  };
  const activity: string[] = [];
  const page = Object.assign(new EventTarget(), {
    fetch: request,
    Worker: class {},
    WebSocket: class extends EventTarget {},
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    postMessage(data: { twitchAdblockerActivity?: { state: string } }) {
      if (data.twitchAdblockerActivity) activity.push(data.twitchAdblockerActivity.state);
    },
  });
  const { createObjectURL, revokeObjectURL } = URL;
  t.after(() => {
    page.dispatchEvent(new Event('pagehide'));
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });
  installGlobals(t, {
    window: page,
    document: new EventTarget(),
    location: new URL('https://www.twitch.tv/demo'),
    XMLHttpRequest: class extends MockXhr {},
    WORKER_SOURCE: '',
  });
  await import('../src/platforms/Twitch/content/page.ts');
  const socket = new window.WebSocket('wss://hermes.twitch.tv/v1');
  const commercial = () =>
    socket.dispatchEvent(
      new MessageEvent('message', { data: '{"type":"commercial","length":30}' }),
    );

  const aborted = new Request(url, { method: 'POST', body: token, signal: AbortSignal.abort() });
  const clone = t.mock.method(aborted, 'clone');
  await assert.rejects(page.fetch(aborted), { name: 'AbortError' });
  assert.equal(clone.mock.callCount(), 0);

  const controller = new AbortController();
  const late = new Request(url, { method: 'POST', body: token });
  const options = { signal: controller.signal };
  const pending = page.fetch(late, options);
  const reason = new Error('canceled');
  controller.abort(reason);
  options.signal = new AbortController().signal;
  await assert.rejects(pending, (error) => error === reason);
  commercial();
  assert.deepEqual(activity, []);
  assert.deepEqual(sent, []);

  const first = new Request(url, { method: 'POST', body: token, signal: AbortSignal.abort() });
  await page.fetch(first, { signal: null });
  assert.deepEqual(sent, [token.replace('"site"', '"embed"')]);
  commercial();
  assert.deepEqual(activity, ['blocking']);
});
