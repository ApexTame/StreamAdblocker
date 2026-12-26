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

let cachedMp4Bytes: Uint8Array | undefined;
let cachedTsBytes: Uint8Array | undefined;

function crc32Mpeg2(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80000000 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

function buildPsiPacket(pid: number, section: number[]): Uint8Array {
  const packet = new Uint8Array(188);
  packet.fill(0xff);
  packet[0] = 0x47;
  packet[1] = 0x40 | ((pid >> 8) & 0x1f);
  packet[2] = pid & 0xff;
  packet[3] = 0x10;
  packet[4] = 0x00; // pointer_field
  const body = Uint8Array.from(section);
  packet.set(body, 5);
  const crc = crc32Mpeg2(body);
  const offset = 5 + body.length;
  packet[offset] = (crc >>> 24) & 0xff;
  packet[offset + 1] = (crc >>> 16) & 0xff;
  packet[offset + 2] = (crc >>> 8) & 0xff;
  packet[offset + 3] = crc & 0xff;
  return packet;
}

function getBlankTsBytes(): Uint8Array {
  if (!cachedTsBytes) {
    // PAT (PID 0x0000) -> program 1 at PMT PID 0x1000
    const pat = buildPsiPacket(
      0x0000,
      [0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xf0, 0x00],
    );
    // PMT (PID 0x1000) -> H.264 video (PID 0x0100) + AAC audio (PID 0x0101)
    const pmt = buildPsiPacket(
      0x1000,
      [
        0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x00, 0x1b, 0xe1, 0x00,
        0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00,
      ],
    );
    cachedTsBytes = new Uint8Array(pat.length + pmt.length);
    cachedTsBytes.set(pat, 0);
    cachedTsBytes.set(pmt, pat.length);
  }
  return cachedTsBytes;
}

function getBlankMp4Bytes(): Uint8Array {
  if (!cachedMp4Bytes) {
    const raw = atob(BLANK_MP4);
    cachedMp4Bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) cachedMp4Bytes[i] = raw.charCodeAt(i);
  }
  return cachedMp4Bytes;
}

export type BlankFormat = 'ts' | 'mp4';

const MP4_URI_PATTERN = /\.(?:m4s|mp4|cmf[av]?)(?:[?#]|$)/i;

export function blankSegmentResponse(uri = '', format?: BlankFormat): Response {
  const resolved: BlankFormat = format ?? (MP4_URI_PATTERN.test(uri) ? 'mp4' : 'ts');
  const bytes = resolved === 'ts' ? getBlankTsBytes() : getBlankMp4Bytes();
  return new Response(bytes.slice(), {
    status: 200,
    headers: { 'Content-Type': resolved === 'ts' ? 'video/mp2t' : 'video/mp4' },
  });
}

export function createBlankRegistry(limit = 400) {
  const uris = new Map<string, { channel: string; format: BlankFormat }>();
  return {
    add(uri: string, channel: string, format?: BlankFormat) {
      const resolved: BlankFormat = format ?? (MP4_URI_PATTERN.test(uri) ? 'mp4' : 'ts');
      setBounded(uris, uri, { channel, format: resolved }, limit);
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
