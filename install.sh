#!/bin/bash
#
# AI Usage installer.
#
#   bash install.sh [--app-dir DIRECTORY]
# Installs the latest verified release without Node.js or replacing an app.

set -euo pipefail

REPO="dhlotter/ai-usage"
APP="AI Usage.app"
DEST="/Applications"
fail() { echo "Error: $*" >&2; exit 1; }

if [[ $# -ne 0 ]]; then
  [[ $# -eq 2 && "$1" = --app-dir && -n "$2" ]] || fail "Usage: bash install.sh [--app-dir DIRECTORY]"
  DEST="$2"
fi
[[ "$(/usr/bin/uname -s)" = Darwin ]] || fail "AI Usage is macOS only."
[[ "$EUID" -ne 0 ]] || fail 'Run without sudo. Try --app-dir "$HOME/Applications".'
OS_VERSION="$(/usr/bin/sw_vers -productVersion)"
[[ "${OS_VERSION%%.*}" -ge 14 ]] || fail "AI Usage requires macOS 14 or later."
[[ "$DEST" = /* ]] || DEST="$PWD/$DEST"
[[ ! -e "$DEST/$APP" && ! -L "$DEST/$APP" ]] || fail "AI Usage is already installed there. Use npx to update, or quit it and move it to the Trash before reinstalling."
/bin/mkdir -p "$DEST" || fail 'Cannot write to the chosen folder. Try --app-dir "$HOME/Applications".'
TMP="$(/usr/bin/mktemp -d "$DEST/.ai-usage.XXXXXX")" || fail 'Cannot write to the chosen folder. Try --app-dir "$HOME/Applications".'
MNT="$TMP/mnt"

cleanup() {
  # Never recursively remove a path that may still be a disk image mount.
  if [[ -d "$MNT" ]] && ! /bin/rmdir "$MNT" 2>/dev/null && ! /usr/bin/hdiutil detach -quiet "$MNT"; then
    echo "Could not eject $MNT. The temporary files were left in place." >&2
    return
  fi
  /bin/rm -rf "${TMP:?}"
}
trap cleanup EXIT

echo "Finding the latest release..."
/usr/bin/curl -fsSL --proto '=https' --proto-redir '=https' --max-time 30 \
  -o "$TMP/release.json" "https://api.github.com/repos/$REPO/releases/latest" || fail "Could not read the latest release."
TAG="$(/usr/bin/plutil -extract tag_name raw -expect string -o - "$TMP/release.json")" || fail "Missing release tag."
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Unexpected release tag."
NOTES="$(/usr/bin/plutil -extract body raw -expect string -o - "$TMP/release.json")" || fail "Missing release notes."
CHECKSUM_PATTERN='`sha256  ([a-f0-9]{64})`'
[[ "$NOTES" =~ $CHECKSUM_PATTERN ]] || fail "No SHA-256 checksum published in the release notes."
EXPECTED="${BASH_REMATCH[1]}"
DMG_URL="https://github.com/$REPO/releases/download/$TAG/AI.Usage_${TAG#v}_universal.dmg"
echo "Downloading $TAG..."
/usr/bin/curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 \
  -o "$TMP/app.dmg" "$DMG_URL" || fail "Download failed."
ACTUAL="$(/usr/bin/shasum -a 256 < "$TMP/app.dmg")"
[[ "$EXPECTED" = "${ACTUAL%% *}" ]] || fail "Checksum mismatch. The disk image was not installed."
echo "SHA-256 verified."

echo "Installing to $DEST..."
/bin/mkdir "$MNT"
/usr/bin/hdiutil attach -readonly -nobrowse -quiet -mountpoint "$MNT" "$TMP/app.dmg" || fail "Could not mount the disk image."
[[ -d "$MNT/$APP" && ! -L "$MNT/$APP" ]] || fail "The disk image does not contain $APP."
/usr/bin/ditto "$MNT/$APP" "$TMP/$APP"
/usr/bin/codesign --verify --deep --strict -R '=identifier "com.dhlotter.ai-usage"' "$TMP/$APP"
VERSION="$(/usr/bin/plutil -extract CFBundleShortVersionString raw -expect string -o - "$TMP/$APP/Contents/Info.plist")"
[[ "$VERSION" = "${TAG#v}" ]] || fail "The verified app has an unexpected version."
# Keep the normal macOS assessment on first launch, even though curl fetched the image.
/usr/bin/xattr -w com.apple.quarantine "0081;$(printf '%x' "$(/bin/date +%s)");AI Usage Installer;" "$TMP/$APP"
/usr/bin/hdiutil detach -quiet "$MNT"
/bin/mv -n "$TMP/$APP" "$DEST/"
[[ ! -e "$TMP/$APP" ]] || fail "An app already exists at $DEST/$APP. It was not overwritten."
echo "Installed $TAG to $DEST/$APP. Open it from Finder."
echo "If Apple cannot verify the app, see System Settings > Privacy & Security > Open Anyway."
