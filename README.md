# Stream Adblocker

Block video, Shorts, banner, and overlay ads on **Twitch**, **Kick**, **Peacock**, and **YouTube** directly in your browser — **100% zero-proxy**, no accounts, and no tracking.

## Supported Platforms

- **Twitch** — Blocks live pre-rolls, mid-rolls, VOD ads, banners, and overlays while keeping streams in low-latency HD.
- **Kick** — Blocks live ads, VOD ads, end-of-stream ads, and page banners.
- **Peacock** — Blocks pre-rolls, mid-rolls, pause ads, and live channel ad breaks.
- **YouTube** — Dynamically prunes pre-rolls, mid-rolls, Shorts ads, sponsored feed cards, mastheads, and companion banners while preserving watch history.

## Features

- **Zero-proxy & lightweight** — Every request stays directly between your browser and the streaming platform; no remote servers, external filter fetches, or background polling loops.
- Toggle each platform and individual filter options on or off from the popup.
- Pause blocking on any site for 5 to 30 minutes, or until you turn it back on.
- Light and dark popup that follows your browser, or the one you pick.
- Whitelist favorite Twitch, Kick, or YouTube channels anytime (with automatic Twitch subscriber bypass).
- Per-tab blocked ad counter on the toolbar icon and separate totals per platform.
- Optional notifications when ads are blocked (off by default): **Player notification** on Twitch and Kick shows the ad type, quality, and time on the player, and **Card notification** on YouTube and Peacock shows how many ads were blocked.
- All settings, blocked counts, and time saved stay locally in your browser (`chrome.storage.local`).

## Install

- **Chrome / Helium / Chromium (120+):** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and choose `dist/chrome-mv3`.
- **Firefox (142+):** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select `manifest.json` in `dist/firefox-mv3`.

Refresh any open Twitch, Kick, Peacock, or YouTube tabs after installing.

## Build from Source

Requires Node.js 22.18 or later.

```sh
npm ci
npm run build
```

`npm run build` builds both extensions in `dist/chrome-mv3` and `dist/firefox-mv3`. `npm run package` builds both and writes the store packages to `release/`:

- `release/stream-adblocker-chrome-mv3.zip` (Chrome Web Store)
- `release/stream-adblocker-firefox-mv3.zip` (Firefox Add-ons)
- `release/stream-adblocker-source.zip` (Firefox AMO source review)

Run `npm run check` to lint, format-check, typecheck, run knip, run unit tests, and build both extensions.

Before running `npm run test:live` on the real sites, install the matching Chromium build with `npx playwright-core install chromium`. Repeat this after upgrading Playwright. Browser versions can affect how many frames drop during playback.
