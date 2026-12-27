import { MAX_AD_DURATION_SEC } from '../../../../shared/types.ts';
import type { BlankFormat } from '../blank.ts';
import { isMediaHost } from './manifest.ts';

type AdClass = 'none' | 'marked_live' | 'ssai';

interface AdSegmentMedia {
  uri: string;
  duration: number;
  time?: number | undefined;
}

interface PlannedAdMarker {
  id: string;
  duration: number;
  start?: number | undefined;
  end?: number | undefined;
}

export interface AdDetection {
  kind: AdClass;
  adSegments: number[];
  adMedia: AdSegmentMedia[];
  plannedAds: PlannedAdMarker[];
  liveSegments: number;
  trailingLiveOnly: boolean;
  stitched: boolean;
  activeMarker: boolean;
  remainingSec?: number | undefined;
  rollType?: 'preroll' | 'midroll' | undefined;
}

interface ParsedSegment {
  startLine: number;
  uriLine: number;
  title: string;
  duration: number;
  time: number | undefined;
  mapUri: string | undefined;
  mapLine: string | undefined;
}

const TITLE_AD_PATTERN = /(?:Amazon\||stitched(?:-ad)?\b|^DCM,)/i;
const URI_AD_PATTERN = /\/(?:adsquared|stitched(?:-ad)?|_404|processing)(?:\/|\b)/i;
// Fast raw-string pre-check so clean live playlists skip line-splitting and segment parsing.
const ANY_AD_HINT_RE =
  /Amazon\||stitched|DCM,|adsquared|_404|processing|EXT-X-CUE-|EXT-X-TWITCH-AD|X-TV-TWITCH-AD-|SCTE35-OUT|twitch-stitched|twitch-maf-ad|twitch-ad/i;

const HINT_PREFIXES = ['#EXT-X-TWITCH-PREFETCH:', '#EXT-X-PART:', '#EXT-X-PRELOAD-HINT:'] as const;

function quotedAttr(line: string, name: string): string {
  const marker = `${name}="`;
  const start = line.indexOf(marker);
  if (start < 0) return '';

  const valueStart = start + marker.length;
  const end = line.indexOf('"', valueStart);
  return end < 0 ? '' : line.slice(valueStart, end);
}

function numericAttr(line: string, name: string): number {
  const token = `${name}=`;
  let idx = line.indexOf(token);
  while (idx > 0) {
    const prev = line[idx - 1];
    if (prev === ':' || prev === ',') {
      return parseFloat(line.slice(idx + token.length));
    }
    idx = line.indexOf(token, idx + token.length);
  }
  return NaN;
}

function isHintLine(line: string): boolean {
  return HINT_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function extractHintUri(line: string): string | undefined {
  if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
    return line.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim();
  }
  return /URI="([^"]+)"/.exec(line)?.[1];
}

export type BlankUriRegistrar = (uri: string, format?: BlankFormat) => void;

function inferSegmentFormat(uri: string, hasMap: boolean): BlankFormat {
  if (hasMap || /\.(?:m4s|mp4|cmf[av]?)(?:[?#]|$)/i.test(uri)) return 'mp4';
  return 'ts';
}

function registerMediaUri(
  raw: string | undefined,
  base: string,
  onBlankUri: BlankUriRegistrar,
  format?: BlankFormat,
) {
  if (!raw || !URL.canParse(raw, base)) return;
  const resolved = new URL(raw, base);
  if (isMediaHost(resolved)) onBlankUri(resolved.href, format);
}

function isStitchedMarker(line: string): boolean {
  if (!line.startsWith('#EXT-X-DATERANGE:')) return false;

  const cls = quotedAttr(line, 'CLASS');
  const id = quotedAttr(line, 'ID');
  return cls.startsWith('twitch-stitched') || id.startsWith('stitched-ad');
}

function isActiveAdMarker(line: string): boolean {
  return isAdDaterange(line) && !line.startsWith('#EXT-X-CUE-IN');
}

export function isAdDaterange(line: string): boolean {
  if (line.startsWith('#EXT-X-CUE-OUT') || line.startsWith('#EXT-X-CUE-IN')) return true;
  if (line.startsWith('#EXT-X-TWITCH-AD')) return true;
  if (!line.startsWith('#EXT-X-DATERANGE:')) return false;

  const cls = quotedAttr(line, 'CLASS');
  const id = quotedAttr(line, 'ID');

  return (
    cls === 'twitch-maf-ad' ||
    cls.startsWith('twitch-stitched') ||
    cls.startsWith('twitch-ad') ||
    id.startsWith('stitched-ad') ||
    line.includes('X-TV-TWITCH-AD-') ||
    line.includes('SCTE35-OUT')
  );
}

function parseSegments(lines: string[]): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  let pendingStart = -1;
  let pendingExtinf = -1;
  let pendingTitle = '';
  let pendingDuration = 0;
  let pendingTime: number | undefined;
  let currentMap: string | undefined;
  let currentMapLine: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MAP:')) {
      currentMap = /URI="([^"]+)"/.exec(line)?.[1];
      currentMapLine = lines[i]!;
      continue;
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      if (pendingStart < 0) pendingStart = i;
      continue;
    }

    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      if (pendingStart < 0) pendingStart = i;
      const parsed = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length));
      if (!Number.isNaN(parsed)) pendingTime = parsed;
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      if (pendingStart < 0) pendingStart = i;
      const rest = line.slice('#EXTINF:'.length);
      const comma = rest.indexOf(',');
      pendingExtinf = i;
      pendingDuration = parseFloat(comma >= 0 ? rest.slice(0, comma) : rest) || 0;
      pendingTitle = comma >= 0 ? rest.slice(comma + 1).trim() : '';
      continue;
    }

    if (!line.startsWith('#') && pendingExtinf >= 0) {
      segments.push({
        startLine: pendingStart,
        uriLine: i,
        title: pendingTitle,
        duration: pendingDuration,
        time: pendingTime,
        mapUri: currentMap,
        mapLine: currentMapLine,
      });

      if (pendingTime !== undefined && pendingDuration > 0) {
        pendingTime += pendingDuration * 1000;
      }

      pendingStart = -1;
      pendingExtinf = -1;
      pendingTitle = '';
      pendingDuration = 0;
    }
  }

  return segments;
}

function collectStitchedMetadata(lines: string[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  const sources: Array<{ start: number; value: string }> = [];

  for (const line of lines) {
    if (!line.startsWith('#EXT-X-DATERANGE:')) continue;

    const start = Date.parse(quotedAttr(line, 'START-DATE'));
    if (Number.isNaN(start)) continue;

    const duration = numericAttr(line, 'DURATION');
    if (isStitchedMarker(line) && duration > 0) {
      ranges.push({ start, end: start + duration * 1000 });
    }

    if (quotedAttr(line, 'CLASS') === 'twitch-stream-source') {
      sources.push({ start, value: quotedAttr(line, 'X-TV-TWITCH-STREAM-SOURCE') });
    }
  }

  sources.sort((a, b) => a.start - b.start);
  return { ranges, sources };
}

function detectRollType(lines: string[]): 'preroll' | 'midroll' | undefined {
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-DATERANGE:') || !isAdDaterange(line)) continue;
    const roll = quotedAttr(line, 'X-TV-TWITCH-AD-ROLL-TYPE').toUpperCase();
    if (roll === 'PREROLL') return 'preroll';
    if (roll === 'MIDROLL') return 'midroll';
  }
  return undefined;
}

function collectPlannedAds(lines: string[]): PlannedAdMarker[] {
  const markers: PlannedAdMarker[] = [];
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-DATERANGE:')) continue;
    if (quotedAttr(line, 'CLASS') !== 'twitch-maf-ad') continue;
    const planned = numericAttr(line, 'PLANNED-DURATION');
    const duration =
      Number.isFinite(planned) && planned > 0 ? planned : numericAttr(line, 'DURATION');
    if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_AD_DURATION_SEC) continue;
    const startDate = quotedAttr(line, 'START-DATE');
    const start = Date.parse(startDate);
    const id = quotedAttr(line, 'ID') || startDate;
    if (!id) continue;
    markers.push({
      id,
      duration,
      ...(Number.isFinite(start) ? { start, end: start + duration * 1_000 } : {}),
    });
  }
  return markers;
}

// Every ad in a Twitch pod repeats the whole pod's length, and the pod's first marker stays
// listed until the break ends. Measured against the newest segment instead of the viewer's
// clock, which can be wrong.
function remainingAdSeconds(lines: string[], segments: ParsedSegment[]): number | undefined {
  const last = segments.at(-1);
  if (last?.time === undefined) return;
  const edge = last.time + last.duration * 1000;

  let end = edge;
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-DATERANGE:')) continue;
    let length: number;
    if (isStitchedMarker(line)) {
      if (Number(quotedAttr(line, 'X-TV-TWITCH-AD-POD-POSITION')) !== 0) continue;
      length = parseFloat(quotedAttr(line, 'X-TV-TWITCH-AD-POD-FILLED-DURATION'));
    } else if (quotedAttr(line, 'CLASS') === 'twitch-maf-ad') {
      length = numericAttr(line, 'PLANNED-DURATION');
    } else {
      continue;
    }
    const podEnd = Date.parse(quotedAttr(line, 'START-DATE')) + length * 1000;
    if (podEnd > end) end = podEnd;
  }
  return end > edge ? (end - edge) / 1000 : undefined;
}

export function detectAds(body: string): AdDetection {
  if (!ANY_AD_HINT_RE.test(body)) {
    return {
      kind: 'none',
      adSegments: [],
      adMedia: [],
      plannedAds: [],
      liveSegments: 0,
      trailingLiveOnly: false,
      stitched: false,
      activeMarker: false,
    };
  }

  const trimmed = body.split(/\r?\n/).map((line) => line.trim());
  const stitched = trimmed.some(isStitchedMarker);
  const segments = parseSegments(trimmed);
  const { ranges, sources } = stitched
    ? collectStitchedMetadata(trimmed)
    : { ranges: [], sources: [] };

  const adSegments: number[] = [];
  const adMedia: AdSegmentMedia[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const uri = trimmed[seg.uriLine]!;
    let isAd = TITLE_AD_PATTERN.test(seg.title) || URI_AD_PATTERN.test(uri);

    if (!isAd && stitched) {
      if (seg.title && seg.title.toLowerCase() !== 'live') {
        isAd = true;
      } else if (seg.time !== undefined) {
        const end = seg.time + seg.duration * 1000;
        const overlapsRange = ranges.some(
          (range) =>
            Math.min(end, range.end) - Math.max(seg.time!, range.start) > seg.duration * 500,
        );

        if (overlapsRange) {
          isAd = true;
        } else {
          let activeSource: string | undefined;
          for (const source of sources) {
            if (source.start <= seg.time) activeSource = source.value;
          }
          if (activeSource && activeSource !== 'live') isAd = true;
        }
      }
    }

    if (isAd) {
      adSegments.push(i);
      if (
        Number.isFinite(seg.duration) &&
        seg.duration > 0 &&
        seg.duration <= MAX_AD_DURATION_SEC
      ) {
        adMedia.push({
          uri,
          duration: seg.duration,
          ...(seg.time !== undefined ? { time: seg.time } : {}),
        });
      }
    }
  }

  const activeMarker = trimmed.some(isActiveAdMarker);
  const remainingSec = remainingAdSeconds(trimmed, segments);
  const rollType = detectRollType(trimmed);
  const liveSegments = segments.length - adSegments.length;
  const trailingLiveOnly =
    adSegments.length > 0 &&
    liveSegments > 0 &&
    adSegments[adSegments.length - 1] === adSegments.length - 1;

  if (adSegments.length || trimmed.some(isAdDaterange)) {
    return {
      kind: adSegments.length ? 'ssai' : 'marked_live',
      adSegments,
      adMedia,
      plannedAds: adSegments.length ? [] : collectPlannedAds(trimmed),
      liveSegments,
      trailingLiveOnly,
      stitched,
      activeMarker,
      remainingSec,
      rollType,
    };
  }
  return {
    kind: 'none',
    adSegments,
    adMedia: [],
    plannedAds: [],
    liveSegments,
    trailingLiveOnly: false,
    stitched: false,
    activeMarker: false,
  };
}

export function isCleanBackup(body: string): boolean {
  const result = detectAds(body);
  return result.kind !== 'ssai' && !result.stitched;
}

export function stripAdMarkers(
  body: string,
  onBlankUri?: BlankUriRegistrar,
  base?: string,
): string {
  const hasMap = body.includes('#EXT-X-MAP:');
  const lines = body.split(/\r?\n/);
  const output: string[] = [];
  let afterStitchedEnd = false;

  for (const raw of lines) {
    const line = raw.trim();

    if (isStitchedMarker(line)) {
      afterStitchedEnd = true;
      continue;
    }

    if (isAdDaterange(line)) continue;

    if (afterStitchedEnd && isHintLine(line)) {
      if (onBlankUri && base) {
        const hintUri = extractHintUri(line);
        registerMediaUri(
          hintUri,
          base,
          onBlankUri,
          hintUri ? inferSegmentFormat(hintUri, hasMap) : undefined,
        );
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      afterStitchedEnd = false;
    }

    output.push(raw);
  }

  return output.join('\n');
}

function adjustSequenceHeader(output: string[], tag: string, delta: number): boolean {
  if (!delta) return true;
  const index = output.findIndex((line) => line.trim().startsWith(`${tag}:`));
  const existing = index >= 0 ? output[index]!.trim() : undefined;
  const previous = existing === undefined ? 0 : Number(existing.slice(tag.length + 1));
  if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(previous + delta)) {
    return false;
  }
  if (index >= 0) {
    output[index] = `${tag}:${previous + delta}`;
  } else {
    output.splice(Math.min(1, output.length), 0, `${tag}:${delta}`);
  }
  return true;
}

// Register only media that needs a format-matched blank after trimming.
export function blankAdSegments(
  body: string,
  base: string,
  onBlankUri: BlankUriRegistrar,
  detection = detectAds(body),
): string {
  if (detection.kind === 'none') return body;
  if (detection.kind === 'marked_live') return stripAdMarkers(body, onBlankUri, base);

  const lines = body.split(/\r?\n/);
  const trimmed = lines.map((line) => line.trim());
  const segments = parseSegments(trimmed);

  // Once live segments follow a finished preroll/midroll, drop the stale leading ad segments
  // and advance media/discontinuity sequence numbers so playback starts directly on live video.
  if (detection.trailingLiveOnly && !body.includes('#EXT-X-KEY:')) {
    const firstLiveIndex = detection.adSegments.length;
    const firstLive = segments[firstLiveIndex]!;
    const removedLines = new Set<number>();

    for (const seg of segments.slice(0, firstLiveIndex)) {
      for (let lineIndex = seg.startLine; lineIndex <= seg.uriLine; lineIndex++) {
        removedLines.add(lineIndex);
      }
    }

    let removedDiscontinuities = 0;
    for (const lineIndex of removedLines) {
      if (trimmed[lineIndex] === '#EXT-X-DISCONTINUITY') removedDiscontinuities++;
    }

    const output: string[] = [];
    let liveMapWritten = false;

    for (let i = 0; i < lines.length; i++) {
      if (removedLines.has(i)) continue;
      const raw = lines[i]!;
      const line = trimmed[i]!;

      if (isAdDaterange(line) || line.startsWith('#EXT-X-START:')) continue;
      if (line.startsWith('#EXT-X-MAP:') && i < firstLive.startLine) continue;

      if (i === firstLive.startLine && firstLive.mapLine && !liveMapWritten) {
        output.push(firstLive.mapLine);
        liveMapWritten = true;
      }

      if (line.startsWith('#EXT-X-MAP:')) liveMapWritten = true;
      output.push(raw);
    }

    if (
      adjustSequenceHeader(output, '#EXT-X-MEDIA-SEQUENCE', firstLiveIndex) &&
      adjustSequenceHeader(output, '#EXT-X-DISCONTINUITY-SEQUENCE', removedDiscontinuities)
    ) {
      return output.join('\n');
    }
  }

  const hasPlaylistMap = body.includes('#EXT-X-MAP:');
  const adSet = new Set(detection.adSegments);
  const liveMaps = new Set<string>();
  const adMaps = new Set<string>();
  const adUriLines = new Set<number>();

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const rawUri = trimmed[seg.uriLine]!;

    if (adSet.has(i)) {
      adUriLines.add(seg.uriLine);
      registerMediaUri(rawUri, base, onBlankUri, inferSegmentFormat(rawUri, Boolean(seg.mapUri)));
      if (seg.mapUri) adMaps.add(seg.mapUri);
    } else if (seg.mapUri) {
      liveMaps.add(seg.mapUri);
    }
  }

  for (const mapUri of adMaps) {
    if (!liveMaps.has(mapUri)) {
      registerMediaUri(mapUri, base, onBlankUri, 'mp4');
    }
  }

  const output: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = trimmed[i]!;

    if (isAdDaterange(line) || line.startsWith('#EXT-X-START:')) continue;

    if (isHintLine(line)) {
      const hintUri = extractHintUri(line);
      registerMediaUri(
        hintUri,
        base,
        onBlankUri,
        hintUri ? inferSegmentFormat(hintUri, hasPlaylistMap) : undefined,
      );
      continue;
    }

    if (adUriLines.has(i) && URL.canParse(line, base)) {
      const resolved = new URL(line, base);
      if (isMediaHost(resolved)) {
        output.push(resolved.href);
        continue;
      }
    }

    output.push(raw);
  }

  return output.join('\n');
}
