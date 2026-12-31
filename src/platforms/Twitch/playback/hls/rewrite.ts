import { createAdTagFilter, isCleanBackup } from './ads.ts';
import { isMediaHost } from './manifest.ts';

const ARCHIVE_SEGMENT_TAGS = [
  '#EXTINF:',
  '#EXT-X-PROGRAM-DATE-TIME:',
  '#EXT-X-DISCONTINUITY',
  '#EXT-X-BYTERANGE:',
  '#EXT-X-DATERANGE:',
  '#EXT-X-KEY:',
  '#EXT-X-GAP',
  '#EXT-X-BITRATE:',
] as const;

function resolveTrustedUri(value: string, base: string): string {
  const url = new URL(value, base);
  if (!isMediaHost(url)) throw new Error('Unexpected media host');
  return url.href;
}

function resolveUriAttributes(line: string, base: string): string {
  return line.replace(
    /\bURI="([^"]+)"/g,
    (_, uri: string) => `URI="${resolveTrustedUri(uri, base)}"`,
  );
}

// A new playback session can start at media sequence zero even hours into a stream,
// and Twitch bumps #EXT-X-DISCONTINUITY-SEQUENCE on the native playlist after each ad break.
// Keep both sequence timelines continuous across native <-> backup transitions.
export function alignLive(
  body: string,
  timeline: { offset?: number; discontinuity?: number; boundaries?: number[] },
  switching: boolean,
  previousEnd?: number,
): string {
  const media = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(body);
  const live = /^#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)/m.exec(body);
  if (!media || !live || body.includes('#EXT-X-KEY:')) return body;

  const discMatch = /^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/m.exec(body);
  const currentDisc = discMatch ? Number(discMatch[1]) : 0;

  const nativeOffset = Number(media[1]) - Number(live[1]);
  // The first live session after a blank or DVR pre-roll may start back at zero.
  timeline.offset ??=
    switching && previousEnd !== undefined
      ? Math.max(nativeOffset, previousEnd + 1 - Number(live[1]))
      : nativeOffset;
  if (!switching) {
    timeline.discontinuity = currentDisc;
  } else {
    timeline.discontinuity ??= currentDisc;
  }

  let output = body;
  let first = Number(media[1]);

  if (switching && timeline.offset !== nativeOffset) {
    const sequence = Number(live[1]) + timeline.offset;
    if (Number.isSafeInteger(sequence) && sequence >= 0) {
      first = sequence;
      output = output.replace(media[0], `#EXT-X-MEDIA-SEQUENCE:${sequence}`);
    }
  }

  // The native playlist may put an ad boundary on a segment already served
  // by a backup. Keep the boundaries the player actually saw until they slide out.
  const prior = timeline.boundaries ?? [];
  if (switching) {
    for (const at of prior) if (at < first) timeline.discontinuity++;
  }
  if (prior.length || /^#EXT-X-DISCONTINUITY\r?$/m.test(output)) {
    const boundaries: number[] = [];
    let sequence = first;
    let marked = false;
    const lines: string[] = [];
    for (const line of output.split('\n')) {
      const overlap = switching && previousEnd !== undefined && sequence <= previousEnd;
      if (line.trimEnd() === '#EXT-X-DISCONTINUITY') {
        if (overlap && !prior.includes(sequence)) continue;
        marked = true;
      } else if (line.startsWith('#EXTINF:')) {
        if (overlap && !marked && prior.includes(sequence)) {
          lines.push('#EXT-X-DISCONTINUITY');
          marked = true;
        }
        if (marked) boundaries.push(sequence);
        marked = false;
        sequence++;
      }
      lines.push(line);
    }
    timeline.boundaries = boundaries;
    output = lines.join('\n');
  }

  if (switching && timeline.discontinuity !== undefined && timeline.discontinuity !== currentDisc) {
    if (discMatch) {
      output =
        timeline.discontinuity === 0
          ? output.replace(/^#EXT-X-DISCONTINUITY-SEQUENCE:\d+\r?\n/m, '')
          : output.replace(discMatch[0], `#EXT-X-DISCONTINUITY-SEQUENCE:${timeline.discontinuity}`);
    } else if (timeline.discontinuity > 0) {
      output = output.replace(
        /^#EXT-X-MEDIA-SEQUENCE:\d+/m,
        (line) => `${line}\n#EXT-X-DISCONTINUITY-SEQUENCE:${timeline.discontinuity}`,
      );
    }
  }

  return output;
}

export function resolveMedia(body: string, base: string): string | undefined {
  if (
    !body.startsWith('#EXTM3U') ||
    !isCleanBackup(body) ||
    !/^#EXTINF:[\d.]+,/m.test(body) ||
    body.includes('#EXT-X-GAP') ||
    body.includes('#EXT-X-STREAM-INF:')
  ) {
    return;
  }

  let segments = 0;
  let awaitingSegment = false;
  const isAdTag = createAdTagFilter();
  const output: string[] = [];

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed) {
      output.push(line);
      continue;
    }

    if (isAdTag(trimmed)) continue;

    if (!trimmed.startsWith('#')) {
      if (!awaitingSegment) throw new Error('Unexpected segment');
      awaitingSegment = false;
      segments++;
      output.push(resolveTrustedUri(trimmed, base));
      continue;
    }

    if (trimmed.startsWith('#EXTINF:')) {
      if (awaitingSegment || !(parseFloat(trimmed.slice(8)) > 0)) {
        throw new Error('Invalid segment duration');
      }
      awaitingSegment = true;
    }

    const prefetch = '#EXT-X-TWITCH-PREFETCH:';
    if (trimmed.startsWith(prefetch)) {
      output.push(prefetch + resolveTrustedUri(trimmed.slice(prefetch.length).trim(), base));
      continue;
    }

    output.push(resolveUriAttributes(line, base));
  }

  if (segments && !awaitingSegment) {
    return output.join('\n');
  }
}

interface ArchiveSegment {
  lines: string[];
  uri: string;
  map: string | undefined;
  elapsed: number;
}

// Converts a RECORDING live archive VOD EVENT playlist (index-dvr.m3u8) into a rolling
// live window of the newest segments with monotonic media sequence numbering.
export function archiveWindow(
  body: string,
  base: string,
  cursor: { first: number; base: number; newest: number; playing: boolean } | null,
  nextNumber: number,
  windowSize = 2,
): { text: string; first: number; base: number; newest: number } | undefined {
  if (
    !body.startsWith('#EXTM3U') ||
    body.includes('#EXT-X-STREAM-INF:') ||
    body.includes('#EXT-X-GAP') ||
    !isCleanBackup(body)
  ) {
    return;
  }

  const header: string[] = [];
  const isAdTag = createAdTagFilter();
  const segments: ArchiveSegment[] = [];
  let pending: string[] = [];
  let currentMap: string | undefined;
  let started = false;
  let elapsed = 0;
  let duration = 0;

  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === '#EXT-X-ENDLIST') continue;

    if (!line.startsWith('#')) {
      if (!duration) return;
      segments.push({ lines: pending, uri: line, map: currentMap, elapsed });
      elapsed += duration;
      duration = 0;
      pending = [];
      started = true;
      continue;
    }

    if (isAdTag(line)) continue;

    if (line.startsWith('#EXT-X-MAP:')) {
      if (!/\bURI="[^"]+"/.test(line)) return;
      currentMap = raw;
      started = true;
      continue;
    }

    if (!started && line.startsWith('#EXT-X-TWITCH-ELAPSED-SECS:')) {
      elapsed = Number(line.slice('#EXT-X-TWITCH-ELAPSED-SECS:'.length)) || 0;
    }

    if (line.startsWith('#EXTINF:')) {
      if (duration) return;
      duration = parseFloat(line.slice('#EXTINF:'.length));
      if (!Number.isFinite(duration) || duration <= 0) return;
    }

    started ||= ARCHIVE_SEGMENT_TAGS.some((tag) => line.startsWith(tag));

    (started ? pending : header).push(raw);
  }

  if (!segments.length || duration) return;

  const last = segments.length - 1;
  let first = Math.max(0, segments.length - windowSize);

  if (cursor) {
    const nextIndex = cursor.newest + 1 - cursor.base;
    // On resumption only newly appended DVR chunks can join the newer live timeline.
    first = cursor.playing
      ? Math.max(cursor.first, Math.min(first, nextIndex))
      : Math.max(first, nextIndex);
    if (first > last) return;
  }

  const numbering = cursor?.playing ? cursor.base : nextNumber - first;
  if (!Number.isSafeInteger(numbering + first) || numbering + first < 0) return;

  // The archive lists the whole stream, so resolve and check only what the player will get.
  let resolvedHeader: string[];
  let served: ArchiveSegment[];
  try {
    const resolveLine = (line: string) => resolveUriAttributes(line, base);
    resolvedHeader = header.map(resolveLine);
    served = segments.slice(first).map((seg) => ({
      lines: seg.lines.map(resolveLine),
      uri: resolveTrustedUri(seg.uri, base),
      map: seg.map && resolveLine(seg.map),
      elapsed: seg.elapsed,
    }));
  } catch {
    return;
  }

  const output: string[] = [];
  let wroteSequence = false;

  for (const raw of resolvedHeader) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      output.push(`#EXT-X-MEDIA-SEQUENCE:${numbering + first}`);
      wroteSequence = true;
    } else if (line.startsWith('#EXT-X-TWITCH-ELAPSED-SECS:')) {
      output.push(`#EXT-X-TWITCH-ELAPSED-SECS:${served[0]!.elapsed.toFixed(3)}`);
    } else {
      output.push(raw);
    }
  }

  if (!wroteSequence) {
    output.splice(Math.min(1, output.length), 0, `#EXT-X-MEDIA-SEQUENCE:${numbering + first}`);
  }

  // Start near the tip of the newest 10s DVR chunk instead of 20s back at the start of the window.
  output.push('#EXT-X-START:TIME-OFFSET=-4.0,PRECISE=NO');

  let writtenMap: string | undefined;
  for (const seg of served) {
    if (seg.map && seg.map !== writtenMap) {
      output.push(seg.map);
      writtenMap = seg.map;
    }
    output.push(...seg.lines, seg.uri);
  }

  return {
    text: output.join('\n') + '\n',
    first,
    base: numbering,
    newest: numbering + last,
  };
}
