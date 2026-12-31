import { setBounded } from '../../../shared/bounded.ts';

// Minimal empty fMP4 init segment (ftyp + moov with mp4a and avc1 tracks, zero samples)
// and minimal valid MPEG-TS (PAT + PMT with MPEG-2 CRC32) for .ts live streams.
// Used only as a last-resort fallback when an ad segment cannot be replaced by a live
// backup or live archive, so the player's demuxer receives format-matched valid media.
const BLANK_MP4 =
  'AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAA' +
  'AAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAA' +
  'AAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAt' +
  'aGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAA' +
  'ABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAA' +
  'AgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAA' +
  'AAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAAD' +
  'AAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAA' +
  'AAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAA' +
  'AABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwg' +
  'AAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAA' +
  'AAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6A' +
  'AA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAA' +
  'AAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAAB' +
  'AACCNQAAAAACQAAA';

// PAT points to PMT PID 0x1000, which declares H.264 (0x0100) and AAC (0x0101).
const BLANK_TS =
  'R0AAEAAAsA0AAcEAAAAB8AAqsQSy////////////////////////////////////////////////////////////////////////' +
  '////////////////////////////////////////////////////////////////////////////////////////////////////' +
  '//////////////////////////////////////////////////9HUAAQAAKwFwABwQAA4QDwABvhAPAAD+EB8AAvRLmb////////' +
  '////////////////////////////////////////////////////////////////////////////////////////////////////' +
  '////////////////////////////////////////////////////////////////////////////////////////////////////' +
  '/w==';

export type BlankFormat = 'ts' | 'mp4';

const cachedBytes: Partial<Record<BlankFormat, Uint8Array<ArrayBuffer>>> = {};

export function blankSegmentResponse(format: BlankFormat): Response {
  const ts = format === 'ts';
  const bytes = (cachedBytes[format] ??= Uint8Array.from(atob(ts ? BLANK_TS : BLANK_MP4), (c) =>
    c.charCodeAt(0),
  ));
  return new Response(bytes, {
    headers: { 'Content-Type': ts ? 'video/mp2t' : 'video/mp4' },
  });
}

export function createBlankRegistry(limit = 400) {
  const uris = new Map<string, { channel: string; format: BlankFormat }>();
  return {
    add(uri: string, channel: string, format: BlankFormat) {
      setBounded(uris, uri, { channel, format }, limit);
    },
    get(uri: string) {
      return uris.get(uri);
    },
    clear(channel?: string) {
      if (!channel) return uris.clear();
      for (const [uri, blank] of uris) {
        if (blank.channel === channel) uris.delete(uri);
      }
    },
  };
}
