# AI Usage

A small macOS menu bar app for Claude Code, Codex, GLM, and Antigravity quotas.
See how much you've used, what's left, and when each limit resets.

[Install AI Usage](#install)

---

## Why this exists

I was building this for myself when Peter Steinberger released
[CodexBar](https://github.com/steipete/CodexBar), which supports more
providers and includes a CLI. It is genuinely good and if you want breadth
you should use it: `brew install --cask steipete/tap/codexbar`.

I tried it and it was busier than I wanted, so I carried on with mine. This
supports **Claude Code**, **Codex**, **GLM**, and **Antigravity**, each
toggled on or off in Settings, so you see only the ones you use. Nothing else.

I have been running it daily since. Putting it up in case someone wants the
smaller version.

---

## What it does

- **Menu bar:** Hover for a quota summary. In **Settings > General > Menu bar**,
  choose a provider and quota window to show percentage used, percentage
  remaining, or time until reset. Choose **Icon only** to hide the text.
- **Popover:** Click the menu bar icon to see quota bars and reset times. Switch
  between **Used** and **Remaining** in Settings. The header shows the running
  version and how long ago the newest quota reading was taken. GLM tool calls
  have their own bar and don't count towards the model quota headline.
- **Providers:** See connection status, choose which providers to show, and open
  **Setup** for sign-in instructions, links, or API key controls.
- **Notifications and startup:** Choose a low quota alert threshold and refresh
  interval, and decide whether to start at login.
- **Updates:** In **Settings > General > App**, click **Check for Updates** to
  compare the running app with the latest stable GitHub release. If one is
  available, open the release notes or copy the npm command. The app doesn't
  check in the background or install updates automatically.

---

## Install

Requires macOS 14 or later and works on both Apple Silicon and Intel. Both
installers verify the download and install to `/Applications` by default.

The features above describe the code on `main`. See [GitHub Releases](../../releases)
for what's available to download. The npm installer uses the app release its
published package was built to install, which may lag behind GitHub Releases.

### 1. npm (recommended for installs and updates)

Requires [Node.js](https://nodejs.org/) 22.18 or later. You don't need an npm
account, and the app itself doesn't need Node.js to run.

```bash
npx --prefer-online @dhlotter/ai-usage@latest install
```

If `npx` asks whether to install the package, confirm. Run the same command to
update. Quit AI Usage first if you are updating an older copy. The installer
leaves your settings alone and does nothing if your version is current or newer.

### 2. Shell script (fresh installs without Node.js)

Download [the installer script](https://github.com/dhlotter/ai-usage/blob/main/install.sh),
review it, then run it in Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/dhlotter/ai-usage/main/install.sh -o install-ai-usage.sh && less install-ai-usage.sh
```

If the download fails, stop. After reviewing the script, press **q**, then run:

```bash
bash install-ai-usage.sh
```

The script stops if AI Usage is already installed. To update without Node.js,
quit AI Usage, move the old app to the Trash,
then run the script again. Both installers accept `--app-dir "$HOME/Applications"`
if you can't write to `/Applications`.

### First launch

Open **AI Usage** at the location printed by the installer. For the default
location, open it from Applications in Finder or use Terminal:

```bash
open "/Applications/AI Usage.app"
```

Both installers check the download's SHA-256 and code signature before
installing, so AI Usage opens straight away with no macOS prompt.

AI Usage is not notarised. A [direct download](#direct-download), or a copy
put there by an installer older than npm installer 0.2.10, can still get the
macOS prompt. If macOS says **Apple could not verify** AI Usage on first
launch, the app is already installed. You do not need to reinstall.

1. Click **Done**, not **Move to Bin** (or **Move to Trash**).
2. Open **System Settings > Privacy & Security** and scroll down to **Security**.
3. If you trust the copy you installed, click **Open Anyway** for AI Usage and
   confirm the next prompt.

**Open Anyway** appears after you try to launch the app. The approval applies
only to AI Usage. Once it opens, look for its icon in the menu bar. See
[Apple's instructions](https://support.apple.com/en-us/102445).
If macOS says the app is damaged or will harm your Mac, stop there and do not
override the warning.

### Direct download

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
| **Codex** | `chatgpt.com/backend-api/wham/usage` | `~/.codex/auth.json` | Windows reported for the account |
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

Run the full local check from the repository root. It checks TypeScript and runs
the quota, npm installer, and Rust tests.

```bash
scripts/prepush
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

- Quota fetches run in parallel. The popover can display cached readings while
  it waits for new ones. AI Usage checks Antigravity only after loading provider
  settings.
- The regular refresh respects caching and retry delays. Click **Refresh** in
  the popover to request fresh readings. Saving or clearing an API key clears
  that provider's cache.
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
