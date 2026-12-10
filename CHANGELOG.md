# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.2.2] - 2026-12-10

### Changed

- The Claude Code statusline is now the primary Claude source. While it is fresh (under 15 minutes
  old) the widget does not call the usage endpoint at all, which avoids the endpoint's rate limit.
  The endpoint is used when the statusline is stale or missing, and by Refresh now. A 429 is no
  longer shown while fresh statusline data is on screen.

## [1.2.1] - 2026-12-10

### Changed

- When Anthropic rate-limits the usage endpoint, the widget now waits at least as long as the
  server's `Retry-After` (capped at 6 hours) instead of retrying on its own schedule.
- The panel and the bar's throttled badge show when the next attempt is due.

### Fixed

- A statusline registration made by a portable build now follows the running exe on each launch, so
  Claude Code no longer keeps pointing at a temp folder that no longer exists. A statusLine you
  replaced yourself is left alone.

## [1.2.0] - 2026-11-16

### Added

- Multi-provider quota: provider tabs in the bar and one section per provider in the panel for
  Claude, Codex and Antigravity. The selected tab is remembered across restarts and each tab's colour
  reflects that provider's worst window.
- Codex quota from the local app-server (`codex app-server --stdio`), the newest session transcript,
  or a read-only `wham/usage` request while the stored token is valid.
- Antigravity quota from the running IDE language server over loopback, with Gemini, Claude/GPT and
  Argon pools broken out in the panel and the worst values used for the bar.
- Per-provider notifications and a tray tooltip listing every provider.
- Log redaction now also masks generic `sk-` tokens and JWTs.

### Security

- Codex and Antigravity credentials are never refreshed, rewritten or logged. No token, JWT or CSRF
  value crosses the IPC boundary.

## [1.1.1] - 2026-10-01

### Removed

- Hover tooltip on the bar. It only repeated the percentages already shown.

## [1.1.0] - 2026-09-26

### Added

- Refresh interval picker (5, 10, 15, 30 minutes or 1 hour) in the panel and the tray menu. A
  change takes effect immediately instead of after the current wait.

## [1.0.0] - 2026-09-26

First public release.

### Added

- Always-on-top bar showing the 5-hour session and 7-day weekly windows, with live reset countdowns
  and an animated critter whose mood tracks the quota.
- Detail panel with exact reset times, plan, data source, and the per-model weekly limit when the
  account reports one.
- Desktop notifications when a window crosses 85% and 95%, and when a nearly-spent session window
  resets. Can be turned off in the panel.
- Tray icon that turns amber and red with usage, and a tray menu for common actions.
- Optional Claude Code statusline integration as a fallback data source, with exact restore of any
  previous statusline.
- Once-a-day check for new GitHub releases (notify only, can be turned off).
- Diagnostic log in `%APPDATA%\claude-usage-widget\logs`, with tokens masked.
- Windows installer and portable exe.

### Fixed (since the private builds)

- Left-clicking the tray icon and unticking "Show widget" now hide the widget.
- Launch at login and the statusline command work when running from source.
- Claude Code installed through npm (`claude.cmd`) is detected again, so requests carry the right
  `User-Agent` and "Re-check sign-in" can show `claude auth status`.
- A window whose reset time has passed shows as available instead of its old percentage, and the
  widget polls right after a reset.
- The widget refreshes after sleep or unlock and moves back on-screen when a monitor is removed.
- The panel no longer reads `settings.json` every second while open or hidden.
