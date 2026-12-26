// Runs in the page from document start so a pre-roll can precede the first video frame.
export function observeTwitchVideo() {
  const { document, location } = globalThis;
  if (globalThis !== globalThis.top || location.hostname !== 'www.twitch.tv') return;

  const phases = [];
  let video;
  let dropped = 0;
  let player;
  function start(name) {
    const phase = { name, heights: [], waits: 0, dropped: 0, latency: null, at: performance.now() };
    phases.push(phase);
    return phase;
  }
  let phase = start('before');

  // IVS can attach the video below Twitch's React tree. Latency is optional.
  function findPlayer(element) {
    for (let node = element; node; node = node.parentElement) {
      const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'));
      if (!key) continue;
      for (let fiber = node[key]; fiber; fiber = fiber.return) {
        const instance = fiber.memoizedProps?.mediaPlayerInstance;
        if (typeof instance?.getLiveLatency === 'function') return instance;
      }
      break;
    }
  }

  // The extension's quality label describes the playlist. Only the video tells us what played.
  function sample() {
    const current = [...document.querySelectorAll('video')]
      .filter((item) => !item.paused && item.clientWidth > 0 && item.videoHeight)
      .sort((a, b) => b.clientWidth - a.clientWidth)[0];
    if (!current) return;
    if (video !== current) {
      video = current;
      dropped = 0;
      player = findPlayer(video);
    }
    if (phase.heights.at(-1) !== video.videoHeight) phase.heights.push(video.videoHeight);
    const frames = video.getVideoPlaybackQuality().droppedVideoFrames;
    phase.dropped += Math.max(0, frames - dropped);
    dropped = frames;
    if (player) {
      try {
        const latency = player.getLiveLatency();
        if (Number.isFinite(latency) && latency > 0) phase.latency = latency;
      } catch {
        player = undefined;
      }
    }
  }

  globalThis.addEventListener('message', (event) => {
    if (event.source !== globalThis || event.origin !== location.origin) return;
    const activity = event.data?.twitchAdblockerActivity;
    if (!activity || activity.id !== location.pathname.split('/')[1]?.toLowerCase()) return;
    if (activity.state !== 'blocking' && activity.state !== 'idle') return;
    const blocking = activity.state === 'blocking';
    if (blocking === (phase.name === 'during')) return;
    // Attribute frames dropped since the last sample to the phase that just ended.
    sample();
    phase = start(blocking ? 'during' : 'after');
    sample();
  });
  for (const type of ['playing', 'resize']) {
    document.addEventListener(type, sample, true);
  }
  document.addEventListener(
    'waiting',
    (event) => {
      if (event.target === video && !video.seeking) phase.waits++;
    },
    true,
  );
  globalThis.readTwitchVideo = () => {
    sample();
    return { phases, elapsed: performance.now() - phase.at };
  };
}
