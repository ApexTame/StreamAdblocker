// Runs in the page from document start so a pre-roll can precede the first video frame.
export function observeTwitchVideo() {
  const { document, location } = globalThis;
  if (globalThis !== globalThis.top || location.hostname !== 'www.twitch.tv') return;

  const phases = [];
  const qualityByVideo = new WeakMap();
  let previous;
  let previousTime;
  function start(name) {
    previous = undefined;
    const phase = {
      name,
      heights: [],
      playedHeight: null,
      waits: 0,
      frames: 0,
      dropped: 0,
      latency: null,
      at: performance.now(),
    };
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
    }
  }

  function currentVideo() {
    let widest;
    for (const video of document.querySelectorAll('video')) {
      if (video.paused || video.ended || !video.videoHeight) continue;
      if (video.clientWidth > (widest?.clientWidth ?? 0)) widest = video;
    }
    return widest;
  }
  globalThis.currentTwitchVideo = currentVideo;

  function sample() {
    const video = currentVideo();
    // A boundary snapshot can still show the last frame of the preceding phase.
    if (video && phase.heights.at(-1) !== video.videoHeight) {
      phase.heights.push(video.videoHeight);
    } else if (video && video === previous && !video.seeking && video.currentTime > previousTime) {
      phase.playedHeight = video.videoHeight;
    }
    previous = video;
    if (!video) return;
    previousTime = video.currentTime;
    const quality = video.getVideoPlaybackQuality();
    const baseline = qualityByVideo.get(video);
    // Loading a new source on the same element can reset both counters.
    const reset =
      !baseline ||
      quality.totalVideoFrames < baseline.totalVideoFrames ||
      quality.droppedVideoFrames < baseline.droppedVideoFrames;
    phase.frames += quality.totalVideoFrames - (reset ? 0 : baseline.totalVideoFrames);
    phase.dropped += quality.droppedVideoFrames - (reset ? 0 : baseline.droppedVideoFrames);
    qualityByVideo.set(video, quality);
    try {
      const latency = findPlayer(video)?.getLiveLatency();
      if (Number.isFinite(latency) && latency > 0) phase.latency = latency;
    } catch {
      // IVS may be between player instances during a switch.
    }
  }

  globalThis.addEventListener('message', (event) => {
    if (event.source !== globalThis || event.origin !== location.origin) return;
    const activity = event.data?.twitchAdblockerActivity;
    if (!activity || activity.id !== location.pathname.split('/')[1]?.toLowerCase()) return;
    if (activity.state !== 'blocking' && activity.state !== 'idle') return;
    const blocking = activity.state === 'blocking';
    if (blocking === (phase.name === 'during')) return;
    // Attribute frames since the last sample to the phase that just ended.
    sample();
    phase = start(blocking ? 'during' : 'after');
    sample();
  });
  for (const type of ['playing', 'resize', 'timeupdate']) {
    document.addEventListener(type, sample, true);
  }
  document.addEventListener(
    'waiting',
    (event) => {
      const video = currentVideo();
      if (video && event.target === video && !video.seeking) phase.waits++;
    },
    true,
  );
  globalThis.readTwitchVideo = () => {
    sample();
    return { phases, elapsed: performance.now() - phase.at };
  };
}
