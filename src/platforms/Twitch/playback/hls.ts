export {
  blankAdSegments,
  detectAds,
  isCleanBackup,
  stripAdMarkers,
  type AdDetection,
  type BlankUriRegistrar,
} from './hls/ads.ts';
export {
  closestVariant,
  isPlaylistHost,
  playlistKey,
  streamFromUrl,
  variants,
  type Variant,
} from './hls/manifest.ts';
export { alignLive, archiveWindow, resolveMedia } from './hls/rewrite.ts';
