# December 21, 2026

- Added: A completely new popup — everything is on one simple screen, with each platform's options opening right where you click.
- Added: Current tab status at the top of the popup, with one button to allow or block ads on a Twitch or Kick channel.
- Added: Icons for every ad option and a sample of the in-player notification next to its switch.
- Improved: Darker, cleaner colors, clearer hover highlights, and easier-to-read text.
- Improved: Smoother keyboard use, with focus staying in place when you flip a switch or go back.
- Removed: Separate settings pages for each platform and the notification preview button.
- Fixed: The popup no longer jumps in size or flashes a zero count when it opens.
- Fixed: Options no longer flicker each time you change a setting.
- Fixed: Clicking the space around a platform switch now toggles it.

# December 20, 2026

- Added: YouTube support — dynamically blocks pre-rolls, mid-rolls, Shorts ads, sponsored feed cards, mastheads, and companion banners directly in your browser without proxies.
- Improved: Faster Twitch HD backup failover during ad breaks, single-pass Kick component scanning, lighter filtering and overlay updates, and batched background counter writes.
- Removed: Unused in-player Adblocker notification option on Peacock for a smaller, lighter page script.
- Fixed: Saved per-platform blocked ad totals now load properly in Chromium.
- Fixed: Prevented Twitch live streams from buffering before and during ad breaks by keeping live playback undisturbed during transitions, tightening backup failover, and tolerating brief CDN edge lag.

# December 19, 2026

- Removed: The active platform count from the Platforms header.
- Fixed: The popup now shows Kick channel profile pictures more reliably, including on tabs opened before the extension was installed or reloaded.

# December 16, 2026

- Added: Changelog page accessible from the Platforms screen.
- Fixed: Prevented Twitch ad breaks from randomly falling 20+ seconds behind live by keeping real-time HD and low-latency backups ahead of delayed DVR archives and catching up drifted live playback.
- Fixed: Returning to a subscribed Twitch channel after blocking ads on another Twitch tab or channel no longer shows a stale ad-blocking badge.
- Improved: Lowered background overhead during ad breaks and tightened cleanup across Twitch, Kick, and Peacock.
