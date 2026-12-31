const TICK_MS = 500;
const PLAYER_COUNT_TICKS = 3;
const STUCK_MS = 1000;
const MOVED_S = 0.05;
const MIN_GAP_S = 0.05;
const MAX_GAP_S = 30;
const NUDGE_S = 0.05;
const MAX_LIVE_DRIFT_S = 18;
const TARGET_LIVE_BUFFER_S = 4;
const CATCHUP_COOLDOWN_MS = 10_000;
const START_EVENTS = ['play', 'playing', 'waiting', 'timeupdate'] as const;

export function findGapTarget(buffered: TimeRanges, currentTime: number): number | undefined {
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (currentTime >= start - MIN_GAP_S && currentTime < end - MIN_GAP_S) {
      return undefined;
    }
    const delta = start - currentTime;
    if (delta >= MIN_GAP_S && delta <= MAX_GAP_S) {
      return Math.min(start + NUDGE_S, end);
    }
  }
  return undefined;
}

// Jumps a severely drifted live video (>18s behind its own buffer, e.g. after emergency
// archive or blank fallback ends) back near the live edge while keeping a 4s buffer so
// Twitch's MSE player does not immediately enter a rebuffering loop.
export function findLiveCatchUpTarget(
  buffered: TimeRanges,
  currentTime: number,
): number | undefined {
  if (!buffered.length) return undefined;
  const lastIndex = buffered.length - 1;
  const start = buffered.start(lastIndex);
  const end = buffered.end(lastIndex);
  if (end - currentTime <= MAX_LIVE_DRIFT_S) return undefined;
  const target = Math.max(start + NUDGE_S, end - TARGET_LIVE_BUFFER_S);
  return target > currentTime + MOVED_S && target < end ? target : undefined;
}

export interface ContinuityOptions {
  isBypassed?: () => boolean;
  shouldCatchUp?: () => boolean;
  onCatchUp?: () => void;
}

// Nudges a playing <video> past tiny MSE buffer holes and performs one-shot post-break
// live catch-up if severe buffer drift accumulated during an archive/blank fallback.
// The timer only runs while a video is playing. A player may start before it joins the page,
// where its play event is missed, so later playback events also start the timer.
export function startGapJumper(options: ContinuityOptions = {}) {
  let seen = new WeakMap<HTMLVideoElement, { time: number; ticks: number }>();
  const lastCatchUp = new WeakMap<HTMLVideoElement, number>();
  let players: { url: string; videos: HTMLVideoElement[]; ticks: number } | undefined;
  let timer: number | undefined;

  const stop = () => {
    window.clearInterval(timer);
    timer = undefined;
    players = undefined;
    seen = new WeakMap();
  };

  const tick = () => {
    if (options.isBypassed?.()) return stop();
    let playing = false;
    const catchUp = options.shouldCatchUp?.();
    const url = document.URL;
    const pageVideos = document.getElementsByTagName('video');
    // A video can stall before joining the page and never fire a playback event. Check
    // its container first. Chat mutations can invalidate the page-wide live count.
    if (
      !players ||
      players.url !== url ||
      catchUp ||
      players.videos.some((video, _, videos) => {
        if (video.getRootNode() !== document) return true;
        const parent = video.parentElement;
        return (
          parent &&
          parent !== document.body &&
          parent.getElementsByTagName('video').length > videos.length
        );
      }) ||
      players.videos.every((video) => video.paused) ||
      (players.ticks % PLAYER_COUNT_TICKS === 0 && pageVideos.length !== players.videos.length)
    ) {
      players = { url, videos: Array.from(pageVideos), ticks: 0 };
    }
    players.ticks++;
    const { videos } = players;
    let catchUpVideo: HTMLVideoElement | undefined;
    if (catchUp) {
      let largest = -1;
      for (const video of videos) {
        if (video.paused || video.ended || Number.isFinite(video.duration)) continue;
        const area = video.clientWidth * video.clientHeight;
        if (!catchUpVideo || area > largest) {
          largest = area;
          catchUpVideo = video;
        }
      }
    }
    const now = Date.now();
    for (const video of videos) {
      if (!video.paused) playing = true;
      try {
        if (video.paused || video.seeking || video.ended || video.readyState < 2) {
          seen.delete(video);
          continue;
        }
        const time = video.currentTime;
        if (video === catchUpVideo && now - (lastCatchUp.get(video) ?? 0) >= CATCHUP_COOLDOWN_MS) {
          const liveTarget = findLiveCatchUpTarget(video.buffered, time);
          if (liveTarget !== undefined) {
            lastCatchUp.set(video, now);
            seen.set(video, { time: liveTarget, ticks: 0 });
            video.currentTime = liveTarget;
            options.onCatchUp?.();
            continue;
          }
        }
        const prev = seen.get(video);
        if (!prev || Math.abs(time - prev.time) > MOVED_S) {
          seen.set(video, { time, ticks: 0 });
          continue;
        }
        prev.ticks++;
        if (prev.ticks * TICK_MS < STUCK_MS) continue;
        const target = findGapTarget(video.buffered, time);
        seen.set(video, { time: target ?? time, ticks: 0 });
        if (target !== undefined) video.currentTime = target;
      } catch {
        seen.delete(video);
      }
    }
    if (!playing) stop();
  };

  const start = (event: Event) => {
    if (timer !== undefined) {
      if (players && !players.videos.some((video) => video === event.target)) players = undefined;
      return;
    }
    if (!options.isBypassed?.()) timer = window.setInterval(tick, TICK_MS);
  };
  for (const type of START_EVENTS) document.addEventListener(type, start, true);

  return () => {
    for (const type of START_EVENTS) document.removeEventListener(type, start, true);
    stop();
  };
}
