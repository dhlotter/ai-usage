# AI Usage

A small macOS menu bar app showing how much of your AI coding limits you have used.
One icon, a percentage on hover, a click for the detail. Nothing else.

[Install AI Usage](#install)

<p align="center">
  <img src="docs/screenshot.png" alt="The AI Usage popover, showing Claude Code, Codex and GLM usage bars" width="380">
</p>

---

## Why this exists

I was building this for myself when Peter Steinberger released
[CodexBar](https://github.com/steipete/CodexBar), which does far more: 69
providers, a bundled CLI, the lot. It is genuinely good and if you want breadth
you should use it: `brew install --cask steipete/tap/codexbar`.

I tried it and it was busier than I wanted, so I carried on with mine. This
supports **Claude Code**, **Codex**, **GLM**, and **Antigravity**, each
toggled on or off in Settings, so you see only the ones you use. Nothing else.

I have been running it daily since. Putting it up in case someone wants the
smaller version.

---

## What it does

- **Menu bar icon** with every provider's usage in the hover tooltip, and an optional countdown next to it
- **Click for a popover** with a bar per limit window, the used percentage, and a live reset countdown
- **Settings window** where each provider can be switched on or off, plus general options and an update check
- **Notifications** when a provider crosses a threshold you choose
- **Launch at login**

Choose **Used** for a bar that fills towards the limit, or **Remaining** for a bar that drains as you use it. GLM tool calls have a separate bar and do not affect the model quota headline.

---

## Install

Requires macOS 14 or later and works on both Apple Silicon and Intel. The npm
installer requires [Node.js](https://nodejs.org/) 22.18 or later. You don't need
an npm account, and the app itself doesn't need Node.js to run.

```bash
npx --prefer-online @dhlotter/ai-usage@latest install
```

If `npx` asks whether to install the package, confirm. The installer downloads
the Mac release for that package version, verifies its SHA-256 checksum and app
signature, and copies `AI Usage.app` to `/Applications`. Open **AI Usage** from
Finder and look for its icon in the menu bar.

### First launch

AI Usage is not notarised. If macOS shows **"AI Usage.app" Not Opened** the
first time you open it, the installation has already succeeded. You do not need
to reinstall.

1. Click **Done**, not **Move to Bin** (or **Move to Trash**).
2. Open **System Settings > Privacy & Security** and scroll down to **Security**.
3. If you trust the copy you installed, click **Open Anyway** for AI Usage and
   confirm the next prompt.

This approval applies only to AI Usage. See
[Apple's instructions](https://support.apple.com/en-us/102445).

### Already installed?

Run the same command to update. If an update is available, quit AI Usage and
run the command again. The installer verifies the new copy before replacing the
old one and leaves your settings alone. If your version is current or newer,
nothing is downloaded or replaced.

**Settings > General > App** shows the version you are running. Click
**Check for Updates** to compare it with the latest stable GitHub release. If an
update is available, you can open the release page or copy the npm command.
The app does not check in the background or install updates automatically.

In **Settings > General > Menu bar**, choose a provider and what to show. A
quota window can show percentage used, percentage remaining, or time until its
reset. Choose **Icon only** to hide the text. The popover still opens on click.

### Without Node.js

Download the `.dmg` from [GitHub Releases](../../releases), open it, and drag
`AI Usage.app` into Applications. The same [first launch](#first-launch) steps
apply. You can also [build from source](#dev).

---

## What it accesses

Worth being specific, since this app reads credentials.

The app uses these network services:

| | |
|---|---|
| `api.anthropic.com` | Claude Code usage |
| `chatgpt.com` | Codex usage |
| `api.z.ai` | GLM usage |
| Antigravity local service or the signed-in `agy` CLI | Antigravity quota |
| `api.github.com` | Release metadata when you click Check for Updates |

There is no telemetry or analytics. The update check sends no provider data or credentials.

**Keys only ever travel inward.** The app can store a key and report whether one
exists, but never reads a stored key back out to the frontend, and passes it to
`security` over stdin rather than on the command line where it would show up in
the process list. Credential handling is all in
[`src-tauri/src/providers.rs`](src-tauri/src/providers.rs).

---

## Providers

| Provider | Source | Credential | Windows shown |
|---|---|---|---|
| **Claude Code** | `api.anthropic.com/api/oauth/usage` | Keychain item Claude Code wrote (`Claude Code-credentials`) | 5-hour, weekly |
| **Codex** | `chatgpt.com/backend-api/wham/usage` | `~/.codex/auth.json` | 5-hour, weekly |
| **GLM** | `api.z.ai/api/monitor/usage/quota/limit` | Your Z.ai API key, in Settings | 5-hour model quota, separate tool calls |
| **Antigravity** | Desktop app or editor hub, with `agy` CLI fallback | Sign in through Antigravity or `agy` | Quota windows reported by Antigravity |

### Why the credentials differ

These are not interchangeable auth methods, they are what each vendor allows.

Claude and Codex expose subscription limits only to their own CLI's stored credential.
Anthropic [banned third-party OAuth for subscription accounts in February 2026](https://alternativeto.net/news/2026/2/anthropic-officially-bans-using-subscription-authentication-for-third-party-claude-use),
and its API keys report organisation spend in dollars, which is a different measurement
entirely. So for those two, the app reads the credential the official CLI already stored.
Install and sign into the CLI once and they work with no further setup.

GLM is the opposite: ZCode's stored OAuth token is rejected by the quota endpoint, while a
normal Z.ai API key works. So GLM takes a key, entered in Settings and stored in the
Keychain as `ai-usage-glm`.

For Antigravity, AI Usage asks the desktop app or editor hub first. If neither
reports quota, it uses a compatible, signed-in [Antigravity CLI](https://antigravity.google/product/antigravity-cli).
The desktop app can stay closed when the CLI is signed in.

**These endpoints are undocumented.** They can change or be locked down without notice.

---

## Layout

```
src/
  main.tsx        Mounts App or Settings, chosen by window label
  App.tsx         Popover: the usage list
  Settings.tsx    Settings window: General and Providers
  shared.tsx      Types, provider table, settings storage, shared controls
  App.css         Palette and shared controls
  Settings.css    Settings window layout

src-tauri/src/
  lib.rs          Tray icon, popover positioning, settings window, autostart
  providers.rs    Fetching, caching, and API key storage
  updates.rs      On-demand check against GitHub Releases
```

Both windows load the same bundle. `main.tsx` renders one or the other based on
`getCurrentWindow().label`. They keep separate React state and stay in sync over a
`settings-changed` Tauri event.

---

## Dev

```bash
npm install
npm run tauri dev
```

Run the tests:

```bash
cd src-tauri && cargo test
```

Build a universal release:

```bash
rustup target add x86_64-apple-darwin
npm run tauri build -- --target universal-apple-darwin
```

Output lands in `src-tauri/target/universal-apple-darwin/release/bundle/`.

The npm installer lives in `scripts/npm-installer`. For a new app release,
update its pinned app version and DMG checksum, test an upgrade from the
previous app release, and publish a new npm package version. Publishing a DMG
to GitHub alone does not change what `npx` installs.

---

## Notes

- Fetches run in parallel and start at launch rather than waiting for the webview.
  The popover also paints from the cache while the live fetch is still running, so
  rows fill in one at a time instead of the panel sitting blank until the slowest
  provider returns.
- Results are cached for 60s, with a 60s backoff on errors and a longer one when
  rate limited. Saving or clearing an API key clears that provider's cache so a
  correct key takes effect immediately.
- The tray icon is a template image, so macOS tints it for light and dark menu bars.

---

## Licence

[MIT](LICENSE). Do what you like with it: use it, fork it, ship it in something
you sell, no attribution ceremony required beyond keeping the licence notice.

It comes with no warranty. It reads undocumented endpoints that the vendors can
change at any time, so treat the numbers as a helpful indicator rather than
something to depend on.

Contributions are welcome, though I built this to scratch my own itch and intend
to keep it small. If you want the tool that covers everything, that is
[CodexBar](https://github.com/steipete/CodexBar).
