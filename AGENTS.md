# Stream Adblocker

Stream Adblocker blocks video, Shorts, VOD, banner, and overlay ads on Twitch, Kick, Peacock, and YouTube directly in the browser without external proxies. It uses TypeScript, React, SCSS, and Vite and ships Manifest V3 addons for Chromium/Helium and Firefox.

## Product priorities

- **Keep viewing unobstructed, HD, and low-latency.** Never cover the video or alter viewer mute/volume state during ad breaks. Always prioritize real-time HD live backup streams first, step down to real-time low-latency (`fast_bread=true`) live fallbacks while automatically upgrading back to HD live backups once clean, and reserve delayed HD live archives (`index-dvr.m3u8`) as a last-resort fallback before blank segments so latency stays in sync with chat.
- **Stay zero-proxy and lightweight.** Keep all requests directly between the browser and each streaming platform. Avoid repeated DOM scans, background polling leaks, and heavy runtime bundles in page/worker hooks.
- **Support both browsers.** Account for Chromium and Firefox differences in MV3 background runtimes (`service_worker` vs. `scripts`), `scripting`, `declarativeNetRequest`, and `action` badge APIs.
- **Respect saved state and privacy.** Persist only user preferences, local blocked counts, and local time saved in `chrome.storage.local`. Never log or copy channel names, whitelists, tokens, or auth headers into debug info or commits.

Find the root cause, make the smallest correct change, and remove complexity that no longer serves it. Follow the maintainer's scope and explain real platform constraints clearly.

## Common traps

- **Wrong checkout or loaded build.** Before editing, confirm the checkout path, branch, and working changes. Before browser testing, rebuild and verify the loaded addon comes from `dist/chrome-mv3` or `dist/firefox-mv3` of this checkout.
- **Session correlation and low-res lock-in.** Twitch ties ad state to `Authorization`, `X-Device-Id`, and `Client-Session-Id`, and reuses session IDs on cached masters. Anonymous backup requests must strip all three headers, and any temporary 480p fallback must periodically probe fresh HD sessions instead of staying locked on 480p for the full break.
- **Stale playlists and worker races.** Twitch creates its player worker from a Blob URL and may revoke it immediately, and a switched backup stream can restart `EXT-X-MEDIA-SEQUENCE` at zero. Preserve bounded Blob capture, monotonic live sequence alignment, and generation checks so late responses never revive an ended break.
- **One-way state doors and leaks.** Every state transition needs a clean way back and visible status (480p -> HD upgrade, whitelisted -> resume blocking, paused -> active, overlay mounted -> cleared). Release timers, listeners, Shadow DOM overlays, and worker references on navigation, channel switches, disable/re-enable, or `pagehide`.
- **Work in idle or many tabs.** Every open tab hears every storage change, and every page changes its DOM all the time. Compare `settingsKey` before acting on a save, report only state changes to the background, and let page changes that cannot matter wait for the slow scans. Pages kept in memory (`pagehide` with `persisted`) come back, so do not tear blocking down there.
- **YouTube anti-adblock integrity traps.** Never hide `#player-ads` directly with CSS, never strip `adBreakHeartbeatParams` or `bkaEnforcementMessageViewModel`, and never block `/api/stats/watchtime`, `/api/stats/playback`, `/api/stats/qoe`, or `jnn-pa.googleapis.com`. Keep native-looking `Proxy` hooks, neutralize `onAbnormalityDetected`, and preserve real captchas during `UNPLAYABLE` recovery.

## Cover the affected paths

- **Browsers:** Chromium/Helium 120+ and Firefox 142+.
- **Surfaces:** Live channels, VODs, embedded players (`player.twitch.tv`), popout/moderator views, and non-Twitch pages (must remain untouched).
- **Lifecycle:** Initial channel load (pre-roll rewrite), consecutive mid-rolls with short clean gaps, SPA channel navigation, reload, disable/re-enable, and whitelisting.
- **State:** Default and saved settings, per-tab toolbar badge counts, site pauses that end by themselves or stay until resumed, persistent `totalBlocked`, and the optional `Player notification` (Twitch, Kick) and `Card notification` (YouTube, Peacock), both off by default.

Exercise the applicable cases and state clearly what was tested with controlled fixtures vs. live streams.

## Development and verification

| Task                       | Command or location                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| Install dependencies       | `npm ci`                                                                                                  |
| Full source check + build  | `npm run check` (ESLint, Prettier, TypeScript, Knip, Node unit tests, Vite build for Chromium & Firefox)  |
| Dead-code & unused exports | `npm run knip`                                                                                            |
| Build both browsers        | `npm run build` (`dist/chrome-mv3` and `dist/firefox-mv3`)                                                |
| Package for the stores     | `npm run package` (builds both, then writes the Chromium, Firefox, and source ZIPs to `release/`)         |
| Unit tests only            | `npm test` (`node --test tests/*.test.ts`)                                                                |
| Chromium integration test  | `npm run test:extension` (Playwright against `dist/chrome-mv3`)                                           |
| Firefox integration test   | `npm run test:firefox` (WebDriver BiDi against `dist/firefox-mv3`; set `FIREFOX_PATH` if it is not found) |
| Leak test                  | `npm run test:leaks` (repeated navigation, pauses, and popup visits on every site, and back/forward)      |
| Live site check            | `npm run test:live` (real YouTube, Twitch, and Kick in a desktop Chromium; run it before each release)    |
| Release                    | `npm version patch -m "chore(release): Bump version to %s"`, then `git push --follow-tags`                |
| Format all files           | `npm run format`                                                                                          |

- Fix lint, format, typecheck, knip, and test failures before handoff. Run `npm run check`, `npm run test:extension`, and `npm run test:firefox` after changes affecting playback, background, content scripts, or popup/overlay UI.
- Run `npm run test:leaks` too after changes to workers, listeners, timers, observers, or navigation. When a site changes, `npm run test:live` names the part of it that blocking no longer finds; add the parts new code relies on there.
- When preparing a release, run `npm run package` after the version bump and hand over the ZIPs in `release/` for the store uploads. Building locally is faster than downloading them from the GitHub release, which the pushed `v*` tag creates for everyone else (`.github/workflows/release.yml`).
- Run `git diff --check` before committing or handing off. Distinguish controlled Playwright/unit checks from live Twitch observations and note any unverified browser or live ad-break paths.

## Runtime ownership

| Runtime            | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Shared core        | `src/shared/` owns cross-browser `api`, platform registry (`platforms.ts`), multi-platform storage/validation (`settings.ts`), shared status types (`types.ts`), the light or dark theme (`theme.ts`), the player notification for Twitch and Kick (`playerNotification.ts`), the card notification for YouTube and Peacock (`cardNotification.ts`), and pure formatters (`format.ts`).                                                                                                                                  |
| Platform APIs      | `src/api/Twitch/` owns Twitch GQL (`gql.ts`), Hermes commercial events (`hermes.ts`), and channel profiles (`profile.ts`); `src/api/Kick/` owns Kick channel (`channel.ts`), live IVS (`liveSource.ts`), and VOD (`vodSource.ts`) API resolvers; `src/api/Peacock/` owns Peacock endpoint classifiers (`endpoints.ts`) and playout/config rewriters (`playout.ts`); `src/api/YouTube/` owns YouTube endpoint classifiers (`endpoints.ts`) and player, Shorts and feed pruning with saved time calculations (`prune.ts`). |
| Twitch platform    | `src/platforms/Twitch/` owns `content/{page,worker,bridge}.ts`, `playback/` (modular HLS, HD backups, blank fallback, recovery), `player/continuity.ts`, `channel.ts`, and `rules.json`.                                                                                                                                                                                                                                                                                                                                 |
| Kick platform      | `src/platforms/Kick/` owns `content/{page,worker,bridge}.ts`, `playback/` (`/playback` fetch rewrite, HLS pre-roll/gap rewriter), `player/` (React native ad player & GPT banner blocker), and `channel.ts`.                                                                                                                                                                                                                                                                                                             |
| Peacock platform   | `src/platforms/Peacock/` owns `content/{page,bridge}.ts`, `playback/` (CoreVideoSdk hooks & XHR/fetch OVP playout/ad interceptors), and `channel.ts`.                                                                                                                                                                                                                                                                                                                                                                    |
| YouTube platform   | `src/platforms/YouTube/` owns `content/{page,bridge}.ts`, `playback/` (`Proxy`-based initialData/network/iframe hooks & coalesced player shield), `channel.ts`, and `rules.json`.                                                                                                                                                                                                                                                                                                                                        |
| Background         | `src/background/background.ts`, `src/background/registry.ts`, and `src/background/badge.ts` manage per-platform content script registration, Twitch/YouTube DNR rules, toolbar badges, and `totalBlocked`. Avoid assuming memory survives service worker restarts.                                                                                                                                                                                                                                                       |
| Popup & overlay UI | `src/ui/elements/` owns dumb UI primitives, `src/ui/components/` owns composed widgets and build-time `PlayerNotification` and `CardNotification`, and `src/ui/popup/` owns the single-screen home and changelog views, per-platform options (`options.ts`), the power button's target (`power.ts`), and current-tab status copy (`tabSummary.ts`).                                                                                                                                                                      |

Validate all cross-world `postMessage` and `runtime.onMessage` payloads at runtime boundaries. Keep host permissions and manifest capabilities minimal.

## Taste & code conventions

- **Boundaries.** Complexity belongs at the browser/platform adapter boundary (`src/platforms/<name>/content/`, `src/background/`, `src/platforms/<name>/player/`). Core playback orchestration (`src/platforms/<name>/playback/`) and shared modules (`src/shared/`) stay pure and testable; UI elements and components (`src/ui/`) stay dumb.
- **Types.** Prefer inferred types for locals and explicit types at module boundaries. Never use `any`. Keep strict TypeScript (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`, `verbatimModuleSyntax`) and validate `unknown` inputs.
- **Comments.** Default to no comment. Write a short 1–4 line comment only for an external Twitch/browser quirk, constraint, or invariant the code itself cannot show. Never leave silent lint suppressions without a reason.
- **React & styling.** Use `useEffect` only to synchronize with external systems (storage, tabs, timers); derive everything else in render and act in handlers. Keep all styles in SCSS under `src/assets/style/` with the shared light and dark colors in `src/assets/style/_theme.scss`. UI primitives own their styling via props/variants, and avoid continuously repainting idle CSS animations.
- **Docs & dead code.** Do not maintain file catalogs or repeat code constants in prose — anything that can drift will drift. Remove unused exports, dead styles, and obsolete code (`npm run knip`).
- **Build pipeline.** `manifest.ts` defines both browser manifests; `vite.config.ts` builds the popup, bundles the background and content scripts as standalone IIFE files, compiles SCSS, and rasterizes `src/assets/icons/mark.svg`. `scripts/build.ts` runs it once per browser and `scripts/package.ts` zips the results. In a build, content scripts go in `content/`, styles and the font in `assets/`, network rules in `rules/`, and icons in `icons/`.
- If a guideline here fights the task in front of you, say so loudly and get maintainer sign-off before breaking it.

## Delivery

- Document durable decisions and browser quirks in place and remove obsolete code. Keep scratch files, logs, and credentials out of tracked source and commits.
- Use [commit](.agents/skills/commit/SKILL.md) for commit messages.
- Commit, merge, or push only within the user's request, preserving unrelated work. In the handoff, summarize what changed, what was verified, and any remaining limitations.
