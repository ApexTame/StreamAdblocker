# December 31, 2026

- Improved: You can use the popup before the channel name and picture finish loading.
- Improved: Pausing, resuming, and changing settings are faster with long lists of allowed channels.
- Improved: The notification on Twitch and Kick players shrinks to the time after a few seconds, and opens again when you point at it or when the source or quality changes.
- Improved: Long Kick recordings start playing sooner.
- Improved: Less background work while scrolling YouTube, watching busy Kick chats, playing Peacock videos, or keeping several tabs open.
- Fixed: Twitch recovers more reliably after a connection drops during an ad break and returns to live HD sooner.
- Fixed: Twitch no longer reports a blocked ad after a canceled playback request.
- Fixed: The notification on the Twitch player now says "mid-roll ads" instead of "commercials" when a break is blocked before it starts.
- Fixed: Kick live ads no longer slip through when a duplicate channel check stalls.
- Fixed: Kick can retry a recording after an interrupted download without counting ads from an incomplete playlist.

# December 29, 2026

- Improved: Stream previews on the Twitch homepage use about 80% less data.
- Improved: The notification on Kick recordings now says when the blocked ads are pre-rolls.
- Fixed: Twitch streams no longer stay stuck loading for the length of an ad when you open a channel.
- Fixed: The notification on the Twitch player now names the right type of ad for the whole break, including post-rolls.

# December 27, 2026

- Added: Time saved tracking calculated strictly from known ad durations across Twitch, Kick, and YouTube, shown in the popup header, per-platform stats, and current-tab summary.
- Added: Notification on YouTube and Peacock, showing how many ads were blocked. Turn it on in the popup.
- Fixed: Twitch now skips frozen backup streams and keeps the first live segments after an ad break.
- Fixed: Banners no longer stay on a page when you turn banner blocking on while it is still loading.

# December 26, 2026

- Added: Pause blocking on any site for 5 to 30 minutes, or until you turn it back on.
- Improved: Settings now apply to open pages right away. The popup only asks for a reload when a page really needs one.
- Improved: The popup updates the moment something changes, instead of checking every two seconds.
- Improved: Less background work with several streams open, in busy chats, and while scrolling.
- Fixed: Blocking keeps working when you use the back button to return to a page.
- Fixed: YouTube videos no longer stay muted when blocking is turned off during an ad.
- Fixed: The popup now clearly shows when you're subscribed to a Twitch channel.

# December 25, 2026

- Added: Light and dark mode that follow your browser, with a button to switch.
- Added: Blocked ad counts next to the options for the current tab.
- Improved: New popup with one big button to turn blocking on or off for the current channel.
- Improved: New blue extension icon.
- Improved: Less work on YouTube when searching, scrolling, and opening videos.
- Fixed: The blocked count on the extension icon no longer goes blank or shows the wrong state after turning a platform off and on.

# December 24, 2026

- Added: Allow ads on YouTube channels you want to support.
- Improved: The Blocking ads notice on Twitch now counts down to the end of the ad break when Twitch shares its length.
- Fixed: YouTube videos no longer start muted.
- Fixed: YouTube playlists no longer skip videos that YouTube at first refuses to play.
- Fixed: Twitch streams buffer less during and after ad breaks, including on streams with longer segments.

# December 23, 2026

- Improved: YouTube videos start as fast as they do without the extension.
- Improved: Less background work while scrolling YouTube and during busy Kick chats.
- Fixed: YouTube's ad-block checks no longer detect the extension.
- Fixed: YouTube videos no longer take about 10 seconds to start after an ad is blocked.

# December 22, 2026

- Improved: Smoother YouTube on long videos, with far less work when you move the mouse, seek, or scroll.
- Improved: Redesigned popup that is simpler, faster to use, and easier to read, with every setting on one screen, clearer status for the current tab, and smoother switches and keyboard control.
- Added: New extension icon.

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
