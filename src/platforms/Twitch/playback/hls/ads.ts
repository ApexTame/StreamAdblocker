import { MAX_AD_DURATION_SEC } from '../../../../shared/types.ts';
import type { BlankFormat } from '../blank.ts';
import { isMediaHost } from './manifest.ts';

type AdClass = 'none' | 'marked_live' | 'ssai';
type RollType = 'preroll' | 'midroll' | 'postroll';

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
  /** The type of the newest ad, if its marker states one. */
  rollType?: RollType | undefined;
  /** The first pre-roll or mid-roll listed, only for deciding if a break can seed the timeline. */
  firstRollType?: 'preroll' | 'midroll' | undefined;
}

interface RollMarker {
  start: number;
  end: number;
  type: RollType | undefined;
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
const URI_AD_PATTERN = /(?:^|\/)(?:adsquared|stitched(?:-ad)?|_404|processing)(?:\/|\b)/i;
// Fast raw-string pre-check so clean live playlists skip line-splitting and segment parsing.
const ANY_AD_HINT_RE =
  /Amazon\||stitched|DCM,|adsquared|_404|processing|EXT-X-CUE-|EXT-X-DISCONTINUITY\s|EXT-X-TWITCH-AD|X-TV-TWITCH-AD-|SCTE35-OUT|twitch-maf-ad|twitch-ad/i;

const ROLL_TYPE_PATTERN = /[:,]X-TV-TWITCH-AD-ROLL-TYPE="?((?:pre|mid|post)roll)"?(?:,|$)/i;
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
      const start = idx + token.length;
      return parseFloat(line.slice(line[start] === '"' ? start + 1 : start));
    }
    idx = line.indexOf(token, idx + token.length);
  }
  return NaN;
}

function isHintLine(line: string): boolean {
  return HINT_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function isAdUri(uri: string): boolean {
  return URI_AD_PATTERN.test(uri.split(/[?#]/, 1)[0]!);
}

// The first ad prefetch can have an opaque URL before Twitch lists a full segment.
export function createAdTagFilter(stitched = false) {
  let pendingTransition = false;
  return (line: string): boolean => {
    if (line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) {
      pendingTransition = false;
      return false;
    }
    if (line === '#EXT-X-DISCONTINUITY' || (stitched && isStitchedMarker(line)))
      pendingTransition = true;
    if (!isHintLine(line)) return isAdDaterange(line);
    if (pendingTransition) return true;
    const uri = line.startsWith('#EXT-X-TWITCH-PREFETCH:')
      ? line.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim()
      : quotedAttr(line, 'URI');
    return isAdUri(uri);
  };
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

function isAdDaterange(line: string): boolean {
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
      pendingTime = Number.isNaN(parsed) ? undefined : parsed;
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

function collectAdMetadata(lines: string[], segments: ParsedSegment[]) {
  const ranges: Array<{ start: number; end: number; breakEnd: number }> = [];
  const sources: Array<{ start: number; value: string }> = [];
  const markers: RollMarker[] = [];
  const first = segments.reduce(
    (time, seg) => Math.min(time, seg.time ?? -Infinity),
    segments[0]?.time ?? -Infinity,
  );
  const last = segments.at(-1);
  const edge = last?.time === undefined ? undefined : last.time + last.duration * 1000;
  let countdownEnd = -Infinity;
  let stitched = false;
  let activeMarker = false;
  let firstRollType: AdDetection['firstRollType'];

  for (const line of lines) {
    if (!line.startsWith('#EXT-X-DATERANGE:')) {
      if (isAdDaterange(line) && !line.startsWith('#EXT-X-CUE-IN')) activeMarker = true;
      continue;
    }

    const start = Date.parse(quotedAttr(line, 'START-DATE'));
    const cls = quotedAttr(line, 'CLASS');
    if (cls === 'twitch-stream-source' && Number.isFinite(start)) {
      sources.push({ start, value: quotedAttr(line, 'X-TV-TWITCH-STREAM-SOURCE') });
    }
    if (!isAdDaterange(line)) continue;

    const planned = numericAttr(line, 'PLANNED-DURATION');
    const type = ROLL_TYPE_PATTERN.exec(line)?.[1]?.toLowerCase() as RollType | undefined;
    const isStitched = isStitchedMarker(line);
    let breakEnd = Infinity;
    if (isStitched) {
      // Twitch repeats the whole pod length on each ad. Only the first anchors its end.
      const pod =
        numericAttr(line, 'X-TV-TWITCH-AD-POD-POSITION') === 0
          ? numericAttr(line, 'X-TV-TWITCH-AD-POD-FILLED-DURATION')
          : 0;
      if (pod > 0 && Number.isFinite(start))
        countdownEnd = Math.max(countdownEnd, start + pod * 1000);

      // A completed marker can linger after the break. A plan alone cannot prove it ended.
      const duration = numericAttr(line, 'DURATION');
      if (Number.isFinite(start) && duration > 0) {
        breakEnd = Math.max(
          start + Math.max(duration, planned || 0, pod || 0) * 1000,
          Date.parse(quotedAttr(line, 'END-DATE')) || -Infinity,
        );
      }
      ranges.push({ start, end: start + duration * 1000, breakEnd });
      if (breakEnd <= first) continue;
      stitched = true;
    } else if (cls === 'twitch-maf-ad' && planned > 0 && Number.isFinite(start)) {
      countdownEnd = Math.max(countdownEnd, start + planned * 1000);
    }
    activeMarker = true;
    if (type || isStitched) markers.push({ start, end: breakEnd, type });
    const roll = quotedAttr(line, 'X-TV-TWITCH-AD-ROLL-TYPE').toUpperCase();
    if (roll === 'PREROLL') firstRollType ??= 'preroll';
    if (roll === 'MIDROLL') firstRollType ??= 'midroll';
  }

  sources.sort((a, b) => a.start - b.start);
  const remainingSec =
    edge !== undefined && countdownEnd > edge ? (countdownEnd - edge) / 1000 : undefined;
  return { ranges, sources, markers, edge, stitched, activeMarker, firstRollType, remainingSec };
}

// Twitch can list finished, playing and upcoming markers together, in any order.
function rollTypeAt(markers: RollMarker[], time = NaN): RollType | undefined {
  const covering = markers.filter(({ start, end }) => !(start > time || end <= time));
  // Overlapping breaks go to the one that started last. Without times, all have to agree.
  const latest = Number.isNaN(time) ? NaN : Math.max(...covering.map(({ start }) => start));
  const types = new Set(covering.filter(({ start }) => !(start < latest)).map(({ type }) => type));
  return types.size === 1 ? [...types][0] : undefined;
}

function findRollType(
  { markers, edge }: ReturnType<typeof collectAdMetadata>,
  newestAd: ParsedSegment | undefined,
): RollType | undefined {
  if (newestAd) {
    return rollTypeAt(markers, (newestAd.time ?? NaN) + newestAd.duration * 500);
  }
  // Twitch announces a break before its first segment.
  const open = markers.filter(({ end }) => !(end <= edge!));
  const announced = open.every(({ start }) => start > edge!);
  return rollTypeAt(open, announced ? undefined : edge);
}

function isStitchedAd(
  seg: ParsedSegment,
  { ranges, sources }: ReturnType<typeof collectAdMetadata>,
) {
  if (!ranges.length) return false;
  const unfamiliar = !!seg.title && seg.title.toLowerCase() !== 'live';
  const time = seg.time;
  if (time === undefined) return unfamiliar;

  let source: (typeof sources)[number] | undefined;
  for (const item of sources) {
    if (item.start > time) break;
    source = item;
  }
  if (source?.value && source.value !== 'live') return true;

  const end = time + seg.duration * 1000;
  const half = seg.duration * 500;
  let breakEnd = -Infinity;
  for (const range of ranges) {
    if (Math.min(end, range.end) - Math.max(time, range.start) > half) return true;
    // A new marker can start slightly after its first segment and still lack a duration.
    if (range.start > time + half) continue;
    breakEnd = Math.max(breakEnd, range.breakEnd);
  }
  const returnedLive = source?.value === 'live' && source.start >= breakEnd;
  return unfamiliar && !returnedLive;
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
  const segments = parseSegments(trimmed);
  const metadata = collectAdMetadata(trimmed, segments);

  const adSegments: number[] = [];
  const adMedia: AdSegmentMedia[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const uri = trimmed[seg.uriLine]!;
    if (TITLE_AD_PATTERN.test(seg.title) || isAdUri(uri) || isStitchedAd(seg, metadata)) {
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

  const liveSegments = segments.length - adSegments.length;
  const trailingLiveOnly =
    adSegments.length > 0 &&
    liveSegments > 0 &&
    adSegments[adSegments.length - 1] === adSegments.length - 1;

  if (adSegments.length || trimmed.some(createAdTagFilter())) {
    return {
      kind: adSegments.length ? 'ssai' : 'marked_live',
      adSegments,
      adMedia,
      plannedAds: adSegments.length ? [] : collectPlannedAds(trimmed),
      liveSegments,
      trailingLiveOnly,
      stitched: metadata.stitched,
      activeMarker: metadata.activeMarker,
      remainingSec: metadata.remainingSec,
      rollType: findRollType(
        metadata,
        adSegments.length ? segments[adSegments.at(-1)!] : undefined,
      ),
      firstRollType: metadata.firstRollType,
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

export function stripAdMarkers(body: string, stitched: boolean): string {
  const isAdTag = createAdTagFilter(stitched);
  return body
    .split(/\r?\n/)
    .filter((raw) => !isAdTag(raw.trim()))
    .join('\n');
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
  if (detection.kind === 'marked_live') return stripAdMarkers(body, detection.stitched);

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
    const isAdTag = createAdTagFilter(detection.stitched);
    let liveMapWritten = false;

    for (let i = 0; i < lines.length; i++) {
      if (removedLines.has(i)) continue;
      const raw = lines[i]!;
      const line = trimmed[i]!;

      if (isAdTag(line) || line.startsWith('#EXT-X-START:')) continue;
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

    // A hint can become the first live segment. Omit it without registering a blank.
    if (isHintLine(line)) continue;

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
