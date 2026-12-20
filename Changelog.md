# December 20, 2026

- Fixed: Prevented Twitch live streams from buffering before and during ad breaks by keeping live playback undisturbed during transitions, tightening backup failover, and tolerating brief CDN edge lag.

# December 19, 2026

- Removed: The active platform count from the Platforms header.
- Fixed: The popup now shows Kick channel profile pictures more reliably, including on tabs opened before the extension was installed or reloaded.

# December 16, 2026

- Added: Changelog page accessible from the Platforms screen.
- Fixed: Prevented Twitch ad breaks from randomly falling 20+ seconds behind live by keeping real-time HD and low-latency backups ahead of delayed DVR archives and catching up drifted live playback.
- Fixed: Returning to a subscribed Twitch channel after blocking ads on another Twitch tab or channel no longer shows a stale ad-blocking badge.
- Improved: Lowered background overhead during ad breaks and tightened cleanup across Twitch, Kick, and Peacock.
