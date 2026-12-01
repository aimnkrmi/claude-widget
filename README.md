# Claude Usage Widget

[![CI](https://github.com/aimnkrmi/claude-widget/actions/workflows/ci.yml/badge.svg)](https://github.com/aimnkrmi/claude-widget/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A small always-on-top Windows widget that shows your AI subscription quota at a glance: the 5-hour
session window and the weekly window for **Claude**, **Codex** and **Antigravity**, each with percent
used and a live countdown to reset. The bar has one tab per detected provider; the detail panel shows
all of them, including Antigravity's per-model pools.

No more opening `claude.ai/settings/usage`, the Codex usage page and the Antigravity quota view to
find out whether you have room for one more prompt.

<p align="center">
  <img src="docs/bar.png" alt="The widget bar: 5-hour window at 42% resetting in 3h11m, 7-day window at 71% resetting in 2d4h" width="402"><br>
  <sub>The always-on-top bar</sub>
</p>

<p align="center">
  <img src="docs/panel.png" alt="The detail panel with exact reset times, plan, data source and statusline settings" width="360"><br>
  <sub>Click the bar for the detail panel</sub>
</p>

## Quick start

1. Install [Claude Code](https://docs.anthropic.com/en/docs/claude-code), run `claude` once and sign
   in with your Claude subscription. Codex and Antigravity are picked up automatically if installed.
2. Download the installer or portable exe from the
   [latest release](https://github.com/aimnkrmi/claude-widget/releases/latest) and run it.
3. The bar appears in the top-left corner. Drag it where you like, click a tab to switch provider,
   click the bar for details, and right-click the tray icon for options.

> **Unofficial.** This project is not affiliated with, endorsed by, or supported by Anthropic, OpenAI
> or Google. "Claude", "Codex" and "Antigravity" are trademarks of their respective owners. The
> widget reads local session data and the same usage endpoints the apps themselves use, which are
> undocumented and may change at any time.

## Features

- **Provider tabs** in the ambient bar: Claude, Codex and Antigravity are auto-detected; the selected
  provider's two windows are shown, and every tab's colour tracks that provider's worst window.
- **Detail panel** (click the bar): one section per provider with exact reset times, plan, health,
  data source, and Antigravity's Gemini / Claude+GPT pool detail.
- **Notifications** when any provider's window crosses 85% and 95%, and when a nearly-spent session
  window resets. Titles name the provider.
- **Tray icon** that turns amber and red with the worst provider, so you can hide the bar entirely.
- **Works offline gracefully**: backs off on rate limits, shows cached data as stale, and can fall
  back to numbers from the Claude Code statusline.
- **Private**: no telemetry, no account other than your own, and tokens never reach the UI process.
  Codex and Antigravity credentials are only ever read, never refreshed or rewritten.

## Install

Requires Windows 10/11 and an active Claude subscription you have signed in to with
[Claude Code](https://docs.anthropic.com/en/docs/claude-code) (run `claude` once and log in). Codex
and Antigravity sections appear automatically when those apps are installed and signed in.

Download from the [latest release](https://github.com/aimnkrmi/claude-widget/releases/latest):

| File | Use it when |
|---|---|
| `claude-usage-widget-<version>-setup.exe` | You want a normal install with a Start menu entry and uninstaller (per-user, no admin). |
| `claude-usage-widget-<version>-portable.exe` | You want a single exe you can run from anywhere. |

The builds are not code-signed, so Windows SmartScreen may warn on first run. Choose **More info >
Run anyway**. If you would rather not, [build it yourself](#build-from-source) - it takes a minute.

After launch the widget appears in the top-left corner and in the system tray. Drag it anywhere.

## The critter

The small creature on the left is drawn procedurally on a canvas and animated with the quota. It is
an original design, not any existing character.

| Mood | When | How it looks |
|---|---|---|
| `ok` | under 60% | bouncing along, ears wagging, occasionally blinks |
| `warn` | 60-85% | slower trudge, a sweat drop now and then, body tints pink |
| `alert` | over 85% | panting, sweating, a pulsing `!` |
| `critical` | **95% and up** | wide eyes with pinprick pupils, raised brows, gaping mouth, flushed, heavy sweat, a fast-pulsing red `!!` |
| `spent` | account is rate limited | exhausted, barely moving, panting |
| `sleep` | no data yet | asleep with floating `z`s |

`critical` is the "almost out" band: high enough that the next request may be refused, low enough
that you are not actually throttled yet. The worse of the two windows always wins, so a comfortable
weekly window never masks a nearly-exhausted session one.

It is drawn rather than shipped as a GIF on purpose. A looping GIF cannot know the quota, so it
would contradict the numbers printed right next to it - a cheerful animation beside a 96% bar makes
the number harder to notice, not easier. Drawing it also means no binary assets, no encoder, and
clean scaling on any display. It renders at 24fps and `requestAnimationFrame` stops entirely while
the window is hidden.

To drop it, remove the `<canvas id="critter">` from `bar.html` and its styles; `bar.ts` already
treats the critter as optional.

## Interaction

- **Drag** the bar to move it. Position is persisted and clamped to a visible work area, including
  when a monitor is disconnected or its scaling changes.
- **Click** the bar to open the detail panel. **Esc** closes it.
- **Tray**: left-click shows or hides the bar; right-click for the menu (show widget, click-through,
  refresh now, launch at login, quit, and "Update available" when there is one).
- **Click-through** uses `setIgnoreMouseEvents(true, { forward: true })`, so clicks reach the app
  underneath. Toggle it back from the tray or the panel.

Colours are green below 60%, amber 60-85%, and red above 85% for either window. A
`status: rate_limited` response forces red regardless of the percentage. A window whose reset time
has passed shows as available immediately, and the widget polls right after each reset to confirm.

Settings in the panel: click-through, launch at login, show widget, notifications, and update checks.

## Build from source

Requires Node.js 20+ (CI uses 22).

```bash
npm install
npm start
```

| Command | What it does |
|---|---|
| `npm start` | Build and launch the widget |
| `npm run build` | Compile main/preload (CommonJS) and renderer (ES2022) into `dist/` |
| `npm run typecheck` | Typecheck every source file without emitting |
| `npm test` | Run the unit tests (`node:test`) |
| `npm run dist` | Build the installer and portable exe into `release/` |
| `npm run icons` | Regenerate the tray and app icons in `assets/` |

There are no runtime npm dependencies - only `electron`, `electron-builder`, `typescript` and
`@types/node` in devDependencies.

### Releasing

1. Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
2. Commit, then tag and push: `git tag v1.2.0 && git push --tags`.
3. The Release workflow builds both exes and attaches them to a **draft** GitHub Release. Review it
   and publish.

## How it works

```
src/main/
  main.ts         entry point; also the statusline capture mode
  store.ts        config.json in %APPDATA%/claude-usage-widget
  credentials.ts  locate, read, and atomically rewrite ~/.claude/.credentials.json
  oauth.ts        token refresh, /api/oauth/usage, /api/oauth/profile
  claudecli.ts    run the local `claude` CLI (version probe, auth status)
  normalize.ts    every upstream shape -> UsageSnapshot / pools (the only place that knows fields)
  poller.ts       Claude scheduler, reset-aligned polls, 429 backoff, source precedence
  providers/
    hub.ts        registry, detection, active tab, one aggregate publish path
    claude.ts     adapter over Poller (Claude engine is otherwise unchanged)
    codex.ts      app-server JSON-RPC, session-log tail, read-only wham/usage
    antigravity.ts hub-file discovery + loopback language-server quota RPC
    shared.ts     empty state, tab order, active-provider fallback
    discovery.ts  pure selection: live pid, JWT expiry, transcript rate-limit event
  statusline.ts   register/unregister statusLine; stdin capture mode
  notify.ts       per-provider threshold and reset notifications
  update.ts       daily GitHub release check (notify only)
  log.ts          size-capped diagnostic log with token/JWT masking
  window.ts       bar + panel windows, position persistence, click-through
  tray.ts         tray icon and menu
  ipc.ts          the entire renderer-facing API surface
src/preload/      contextBridge -> narrow, typed IPC
src/renderer/     bar + panel + the critter + shared formatting, plain HTML/CSS/compiled JS
```

The renderer runs with `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true`. All
credential handling and all network I/O happens in the main process. **No access token, refresh
token, JWT or Antigravity CSRF value ever crosses the IPC boundary** - the renderer only ever
receives a normalized provider state.

### Data source

Primary is the OAuth endpoint `GET https://api.anthropic.com/api/oauth/usage`, using the login Claude
Code already stored for you. It needs a `User-Agent: claude-code/<version>` header; without it the
same token gets a 429 that is easy to misdiagnose as a quota problem. The widget probes the installed
Claude Code version (`claude.exe` or the npm `claude.cmd` shim) before its first request.

The response comes in two generations and `normalize.ts` handles both, because the flat keys are
`null` on some accounts while the data lives in a `limits[]` array:

- flat: `five_hour` / `seven_day` with `utilization` (0-100) and an ISO-8601 `resets_at`
- structured: `limits[]` with `kind: session | weekly_all | weekly_scoped`, `percent`, `severity`

`five_hour` / `kind: "session"` maps to the session window, `seven_day` / `kind: "weekly_all"` maps to
the weekly window, and the first `weekly_scoped` entry is shown in the panel as the per-model limit.

### Codex data source

Codex is read locally, in this order:

1. **Codex app-server** - a lazily spawned `codex app-server --stdio` child talks newline-delimited
   JSON-RPC (`initialize`, then `account/rateLimits/read`). The child is reused between polls and
   killed on quit; a crashed server is restarted once before falling back.
2. **Session transcript** - the newest `~/.codex/sessions/**/*.jsonl` files are tail-scanned (last
   2 MiB, five files) for the last `token_count` event, which records `used_percent`,
   `window_minutes` and `resets_at`. This is only as fresh as your last Codex use.
3. **`wham/usage`** - a single read-only `GET https://chatgpt.com/backend-api/wham/usage` using the
   access token already stored in `~/.codex/auth.json`, and only while that token's JWT is unexpired.

Windows are classified by duration (`300` minutes = session, `10080` = weekly), not by the
primary/secondary role, so a Team plan with only a weekly window still renders correctly. The widget
never refreshes or writes `auth.json`.

### Antigravity data source

Antigravity talks to the language server the IDE itself runs. The newest
`~/.gemini/antigravity-ide/daemon/hub_*.json` (or the `antigravity`/`.antigravity` equivalents) is
selected only when its `pid` is alive; the quota call goes to
`POST 127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary` with the
`X-Codeium-Csrf-Token` header, HTTPS first with a `127.0.0.1`-only self-signed exception, then HTTP.

The bar shows the worst 5-hour and worst weekly value across pools; the panel lists Gemini, Claude
and GPT (`3p`), and Argon separately. If the IDE is closed the tab stays (it is installed) and shows
"not running", keeping the last in-memory reading marked stale. Credential storage and VS Code secret
storage are never read or written.

### Polling and failure behaviour

The configured interval (default and minimum 5 minutes; change it from the panel's Refresh card or
the tray's **Refresh every** menu) is pulled forward only to land just after an
upcoming window reset - at most one extra request per reset. The widget also refreshes after the PC
wakes or is unlocked. The plan badge is fetched at most hourly. Data is displayed by walking a
precedence ladder:

1. fresh OAuth data
2. cached OAuth data (last fetch failed)
3. the Claude Code statusline snapshot
4. nothing, shown as "no data"

| Situation | Behaviour |
|---|---|
| `429` | serves the last good snapshot with a *throttled* badge, backs off 15 -> 30 -> 30 -> 60 min |
| `403` | stops polling until relaunch and shows the sign-in-required state |
| `401` | shows the sign-in-required state, keeps the cached snapshot |
| network error | serves the cache and marks it stale |
| `resets_at` in the past | rendered as a rolled-over (available) window, never negative |

Each provider schedules independently from the same interval, is pulled forward to its own next
window reset, and keeps its own backoff. A failure in Codex or Antigravity never stops Claude
polling, and neither can displace the other's last good reading.

## The credential file, and why it is written

`credentials.ts` reads `claudeAiOauth` from the first readable of:

1. `$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json`
2. `$CLAUDE_CONFIG_DIR/.credentials.json`
3. `~/.claude/.credentials.json`

The token needs the `user:profile` scope. A token created by `claude setup-token` does not have it and
will 403; the widget shows a clear "sign in with Claude Code" state instead. Windows Credential
Manager is deliberately **not** read - the service naming is unverified and a wrong guess risks a
destructive write.

**The widget writes to this one file, and only when the token rotates.** Claude Code's refresh tokens
are single-use, so when the access token is refreshed the new refresh token *must* be persisted or
your Claude Code login breaks. The write is therefore the highest-severity risk in the project, and it
is confined to one function with an explicit contract:

1. Parse the response; require non-empty `accessToken` **and** non-empty `refreshToken`.
2. Merge into the in-memory object that was read, preserving all unknown keys (including unrelated
   top-level keys such as `mcpOAuth`).
3. `JSON.stringify` and write `.credentials.json.tmp` in the **same directory** (rename is only
   atomic within a volume).
4. `fs.renameSync(tmp, target)` - atomic on NTFS.
5. On **any** error before step 4, unlink the tmp file and leave `.credentials.json` untouched.

The writer refuses to write an empty access token, an empty refresh token, or `expiresAt: 0` under any
circumstance. That exact failure mode has zeroed out real users' Claude Code logins, so it is
guarded in code and covered by tests, including five consecutive rotations.

If the file is missing, corrupt, or lacks the scope, the widget shows a sign-in state and never
writes anything.

This contract applies to Claude only. `~/.codex/auth.json`, `~/.gemini/**` and Antigravity storage
are never written, and no token refresh is performed for those providers.

## The statusline fallback (optional)

Claude Code can hand the widget its own quota numbers. This is the documented escape hatch if the
undocumented usage endpoint ever changes.

Open the widget's detail panel and press **Register**. With your explicit confirmation the widget adds
to `~/.claude/settings.json`:

```json
{
  "statusLine": { "type": "command", "command": "<path to widget> statusline" }
}
```

- If a `statusLine` already exists, the button becomes **Replace statusline** and asks for explicit
  confirmation first, showing you the current command.
- The exact previous value is stored in the widget's own config, so **Unregister** restores
  `settings.json` byte-for-byte - including deleting the key again if it was not there before. A
  widget that never registered refuses to unregister rather than guessing.
- Every unrelated key in `settings.json` is preserved, and a `.bak` copy is written before the first
  modification.
- The command points at the exe you registered from. If you move a portable exe, register again.

Restart Claude Code (or start a new session) for it to take effect.

In capture mode the process reads one JSON payload from stdin, writes
`%APPDATA%/claude-usage-widget/usage-snapshot.json` atomically, and **exits 0 immediately**. It never
prompts, never touches the network, and never fails loudly, because Claude Code runs statusline
commands inside its own render loop.

> **Note on Windows stdin.** Electron on Windows is a GUI-subsystem binary, so `process.stdin` is
> constructed but never receives data even when a payload is piped in. The capture path reads file
> descriptor 0 directly, which is verified to work. The descriptor is guarded so a blocking read is
> impossible: a TTY or character device returns "no payload" immediately.

Field names in the statusline dialect differ from the API and are normalized in the same place:
`used_percentage` is a 0-100 float and `resets_at` is **Unix epoch seconds**, not ISO-8601. Either
window may be independently absent, which is normal rather than an error.

## Privacy and network use

The widget talks to:

- `api.anthropic.com` - `/api/oauth/usage` and `/api/oauth/profile`, for your own account only;
- the Anthropic OAuth token endpoint, only when your Claude access token needs rotating;
- `chatgpt.com/backend-api/wham/usage` - only when the stored Codex access token is still valid and
  the local app-server and session log cannot answer. Local-only otherwise;
- `127.0.0.1` - the running Antigravity language server, over loopback only;
- `api.github.com` - once a day, to see whether a newer release of this widget exists. Turn this off
  in the panel. Nothing about you is sent beyond a normal HTTPS request.

There is no telemetry. Anthropic's guidance restricts third parties from collecting Claude.ai
credentials; this app never sends your credentials anywhere except the providers' own endpoints. The
single write it performs is the atomic Claude token rotation described below, to a file you already
own. Codex's `auth.json`, Google credentials and Antigravity storage are read-only for this widget.

## Troubleshooting

**"signed out" / "no scope".** Run `claude`, sign in, then press **Re-check sign-in** in the panel.
A token from `claude setup-token` will not work; sign in with Claude Code itself.

**"throttled".** The endpoint returned 429. The widget backs off automatically. A missing or wrong
`User-Agent` also causes 429s; check that `claude --version` works in a terminal.

**No data at all.** Press **Re-check Claude sign-in**; the panel shows the exact error, which
credential file was used, and which token host last worked.

**Codex tab says "not detected".** Install Codex (the desktop app is fine - its bundled CLI is
found under `%LOCALAPPDATA%\OpenAI\Codex\bin`) or set `CODEX_CLI_PATH`. The widget needs either that
executable or `~/.codex/auth.json` to read quota.

**Codex tab says "sign in".** The stored access token was rejected. Run Codex and sign in again; the
widget deliberately does not refresh tokens for you.

**Antigravity says "not running".** Open the Antigravity IDE. Quota is read from its local language
server; there is no remote fallback while it is closed.

**Something else.** Panel > **Open log folder** and look at `main.log` (tokens are masked). Attach
the relevant lines when you [open an issue](https://github.com/aimnkrmi/claude-widget/issues).
When running from source, `CLUW_DEBUG=1` also forwards renderer console output to stdout:

```bash
CLUW_DEBUG=1 npx electron .
```

**Nothing appears.** The widget is in the tray. Left-click the tray icon to toggle it, and check
**Show widget** in the panel.

## Notes for developers

- The renderer is loaded with classic `<script src>` tags, not as ES modules: Chromium refuses
  module scripts over `file://` without `--allow-file-access-from-files`. A classic script cannot
  contain `import`/`export`, and `tsc` appends `export {}` to every external module, so the renderer
  files have no top-level import/export and wrap their bodies in an IIFE. Shared code is published on
  `window` (`format.ts` -> `window.cuwFormat`, `creature.ts` -> `window.cuwCreateCritter`) and loaded
  first; types come from the ambient `src/renderer/api.d.ts`. `test/format.test.ts` runs `format.ts`
  in a `vm` sandbox.
- `tsconfig.renderer.json` sets `isolatedModules: false` for the same reason. The main and preload
  builds keep it on.
- `src/shared/types.ts` is intentionally types-only, so it compiles cleanly into both the CommonJS
  main build and the ES2022 renderer build.
- IPC channel names are duplicated in `src/main/ipc.ts` and `src/preload/index.ts` on purpose: that is
  the trust boundary, and a change on one side should fail to compile rather than silently no-op.
- `tsconfig.json` is typecheck-only (`noEmit`); the two real builds are `tsconfig.main.json` and
  `tsconfig.renderer.json`.
- The userData folder is pinned to `%APPDATA%/claude-usage-widget` in `main.ts`; do not let it follow
  `productName`, or existing installs lose their config and statusline restore data.
- When running from source inside VS Code's terminal, unset `ELECTRON_RUN_AS_NODE` if Electron starts
  as plain Node.

## Scope

Windows only. Builds are not code-signed and there is no auto-installer for updates - the widget
tells you when a release is out and links to it. Out of scope for now: usage history and sparklines,
extra-usage credit balance, multi-account switching, macOS/Linux.

`/api/oauth/usage` is undocumented, so Anthropic could change or remove it. It is isolated entirely
in `oauth.ts` and `normalize.ts` so that a break is a contained fix, and the statusline source is the
documented fallback. Codex's app-server protocol and Antigravity's loopback RPC are likewise
undocumented; each lives behind its own adapter in `src/main/providers/` so a break never affects the
other providers.

Out of scope: Antigravity quota while the IDE is closed (that would require decrypting VS Code secret
storage), Codex token refresh, Codex per-model limits, and usage history.

## FAQ

**Does this use my quota?** It never sends prompts or talks to a model; it only reads your usage
numbers, with one small request every 5 minutes (configurable) plus one just after each window reset.

**Which plans does it support?** Claude subscriptions you sign in to through Claude Code. It was
developed on Pro; Max accounts report the same windows. Plain API keys have no subscription windows,
so there is nothing to show.

**Why does it need Claude Code?** It reuses the login Claude Code already stored, instead of asking
for your password or a token. Nothing is sent anywhere except Anthropic.

**Can I use it on macOS or Linux?** Not yet. The code is mostly portable, but tray, window and
credential behaviour are only tested on Windows. Pull requests welcome.

**How do I uninstall it?** Use *Settings > Apps* (installer) or delete the exe (portable). If you
registered the statusline, press **Unregister** in the panel first so your previous statusline is
restored. Settings and logs live in `%APPDATA%\claude-usage-widget`.

## Contributing

Issues and pull requests are welcome. Please:

- run `npm run typecheck` and `npm test` before opening a PR;
- keep the zero-runtime-dependency rule unless there is a strong reason;
- be extra careful with `credentials.ts`, `oauth.ts` and `statusline.ts` - they write files the user
  depends on, and every change there needs tests;
- never paste real tokens in issues, logs or tests.

## License

[MIT](LICENSE) © aimnkrmi. Security issues: see [SECURITY.md](SECURITY.md).
