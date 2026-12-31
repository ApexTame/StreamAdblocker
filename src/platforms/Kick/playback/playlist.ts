import { MAX_AD_DURATION_SEC } from '../../../shared/types.ts';
import type { BlockedAdSegment } from './types.ts';

export interface KickPlaylistRewriteResult {
  playlist: string;
  segments: BlockedAdSegment[];
}

/** A live window can also start inside a mid-roll, so this only tells for a recording. */
export function areVodPrerolls(segments: readonly BlockedAdSegment[]): boolean {
  return segments.every((segment) => segment.preroll);
}

export function rewriteKickAds(
  body: string,
  source: string,
  adDomains: readonly string[],
  preserveTimeline = false,
): KickPlaylistRewriteResult {
  const unchanged: KickPlaylistRewriteResult = { playlist: body, segments: [] };

  const isMediaPlaylist =
    /^#EXTM3U(?:\r?\n|$)/u.test(body) &&
    !/#EXT-X-(?:STREAM-INF|I-FRAME-STREAM-INF|MEDIA):/u.test(body);
  if (!isMediaPlaylist) return unchanged;

  // Recordings list thousands of segments, so parse their URLs only if one can have an ad host.
  // Upper case, `%`, control characters, and non-ASCII are all that can hide a host's name.
  const canNameAdHost = (text: string): boolean => {
    const lowerCase = text.toLowerCase();
    return (
      ['cloudfront.net', ...adDomains].some((domain) => lowerCase.includes(domain)) ||
      /[^\n\r -$&-~]/.test(text)
    );
  };
  if (!canNameAdHost(source) && !canNameAdHost(body)) return unchanged;

  const lines = body.replace(/\r\n?/gu, '\n').split('\n');
  const isAdHost = (hostname: string): boolean =>
    adDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  const isMediaTailorAdSegment = (url: URL): boolean =>
    url.hostname.endsWith('.cloudfront.net') &&
    /^\/(?:v1\/segment\/[^/]+\/production-kick-vod|tm\/)/u.test(url.pathname);

  interface MediaEntry {
    startLine: number;
    endLine: number;
    // Only known stream.kick.com .ts content can omit its parsed URL.
    url: URL | undefined;
    duration: number;
    isAd: boolean;
  }

  const entries: MediaEntry[] = [];
  let kickIsContent: boolean | undefined;
  let entryStart = -1;
  let entryDuration = Number.NaN;

  try {
    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = (lines[index] ?? '').trim();
      if (trimmed.startsWith('#EXTINF:')) {
        if (entryStart === -1) entryStart = index;
        entryDuration = Number.parseFloat(trimmed.slice(8));
      } else if (/^#EXT-X-(?:DISCONTINUITY$|PROGRAM-DATE-TIME:)/u.test(trimmed)) {
        if (entryStart === -1) entryStart = index;
      } else if (trimmed && !trimmed.startsWith('#')) {
        if (entryStart === -1 || !Number.isFinite(entryDuration) || entryDuration <= 0) {
          return unchanged;
        }
        const plainVideo =
          /^https:\/\/stream\.kick\.com\/[\w./-]+\.ts(?:[?#]|$)/u.test(trimmed) &&
          (kickIsContent ??= !isAdHost('stream.kick.com'));
        const url = plainVideo ? undefined : new URL(trimmed, source);
        entries.push({
          startLine: entryStart,
          endLine: index,
          url,
          duration: entryDuration,
          isAd: !!url && isAdHost(url.hostname),
        });
        entryStart = -1;
        entryDuration = Number.NaN;
      }
    }
  } catch {
    return unchanged;
  }

  // Kick VODs delivered via AWS MediaTailor mix CloudFront SSAI ad segments with stream.kick.com content.
  if (entries.some((entry) => !entry.url || entry.url.hostname === 'stream.kick.com')) {
    for (const entry of entries) {
      if (entry.url && !entry.isAd && isMediaTailorAdSegment(entry.url)) {
        entry.isAd = true;
      }
    }
  }

  if (!entries.length || !entries.some((entry) => entry.isAd)) return unchanged;

  const firstContentIndex = entries.findIndex((entry) => !entry.isAd);
  const blockedSegments: BlockedAdSegment[] = [];
  let offset = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.isAd && entry.url && entry.duration <= MAX_AD_DURATION_SEC) {
      blockedSegments.push({
        id: `${entry.url.hostname}${entry.url.pathname}`,
        duration: entry.duration,
        offset,
        ...(firstContentIndex > 0 && index < firstContentIndex ? { preroll: true } : {}),
      });
    }
    offset += entry.duration;
  }

  const hasComplexTags =
    /#EXT-X-(?:KEY|MAP|BYTERANGE|PART|PRELOAD-HINT|SKIP|DATERANGE|START|GAP|I-FRAMES-ONLY)(?::|\s|$)/u.test(
      body,
    );
  const canTrimLeadingPreroll =
    !preserveTimeline &&
    !hasComplexTags &&
    lines.includes('#EXT-X-ENDLIST') &&
    firstContentIndex > 0 &&
    entries.slice(firstContentIndex).every((entry) => !entry.isAd) &&
    entries.every((entry) => !entry.url || /\.ts$/iu.test(entry.url.pathname));

  if (canTrimLeadingPreroll) {
    const removedLines = new Set<number>();
    for (const entry of entries.slice(0, firstContentIndex)) {
      for (let lineIndex = entry.startLine; lineIndex <= entry.endLine; lineIndex += 1) {
        removedLines.add(lineIndex);
      }
    }

    const output = lines.filter((_, index) => !removedLines.has(index));
    const removedDiscontinuities = [...removedLines].filter(
      (index) => (lines[index] ?? '').trim() === '#EXT-X-DISCONTINUITY',
    ).length;

    const sequenceAdjustments: ReadonlyArray<readonly [string, number]> = [
      ['#EXT-X-MEDIA-SEQUENCE', firstContentIndex],
      ['#EXT-X-DISCONTINUITY-SEQUENCE', removedDiscontinuities],
    ];

    for (const [tag, delta] of sequenceAdjustments) {
      if (!delta) continue;
      const lineIndex = output.findIndex((line) => line.startsWith(`${tag}:`));
      const existingLine = lineIndex === -1 ? undefined : output[lineIndex];
      const previous = existingLine === undefined ? 0 : Number(existingLine.slice(tag.length + 1));
      if (
        !Number.isSafeInteger(previous) ||
        previous < 0 ||
        !Number.isSafeInteger(previous + delta)
      ) {
        return unchanged;
      }
      if (lineIndex === -1) output.splice(1, 0, `${tag}:${delta}`);
      else output[lineIndex] = `${tag}:${previous + delta}`;
    }

    return { playlist: output.join('\n'), segments: blockedSegments };
  }

  // Preserve encryption, byte ranges, and separate A/V timelines; IVS skips segments marked with #EXT-X-GAP.
  const adEndLines = new Set(entries.filter((entry) => entry.isAd).map((entry) => entry.endLine));
  const output = lines.flatMap((line, index) =>
    adEndLines.has(index) && lines[index - 1]?.trim() !== '#EXT-X-GAP'
      ? ['#EXT-X-GAP', line]
      : [line],
  );

  const versionIndex = output.findIndex((line) => line.startsWith('#EXT-X-VERSION:'));
  if (versionIndex === -1) {
    output.splice(1, 0, '#EXT-X-VERSION:8');
  } else {
    const existingLine = output[versionIndex] ?? '';
    const existingVersion = Number(existingLine.split(':')[1]) || 0;
    output[versionIndex] = `#EXT-X-VERSION:${Math.max(8, existingVersion)}`;
  }

  return {
    playlist: output.join('\n'),
    segments: preserveTimeline ? [] : blockedSegments,
  };
}
