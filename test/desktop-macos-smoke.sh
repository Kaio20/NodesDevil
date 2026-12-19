#!/bin/bash
set -euo pipefail
shopt -s nullglob

dmg="${1:?Pass the path to the NodesDevil DMG}"
hdiutil verify "$dmg"

scratch="$(mktemp -d)"
mount="$scratch/disk"
data="$scratch/data"
cleanup() {
  if [[ -n "${pid:-}" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  if [[ -n "${mounted:-}" ]]; then
    hdiutil detach "$mount" || return
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT

mkdir "$mount"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mount"
mounted=1
apps=("$mount"/*.app)
if (( ${#apps[@]} != 1 )); then
  echo "Expected one app bundle in the disk image." >&2
  exit 1
fi

app="${apps[0]}"
codesign --verify --deep --strict "$app"
executable="$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app/Contents/Info.plist")"
binary="$app/Contents/MacOS/$executable"
lipo "$binary" -verify_arch arm64 x86_64

NODESDEVIL_DATA_DIR="$data" "$binary" &
pid=$!
sleep 5
kill -0 "$pid"
test -d "$data/library"
echo "Verified universal macOS bundle and app startup."
