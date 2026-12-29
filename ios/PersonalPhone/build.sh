#!/bin/bash
# Build locally. No portal access, provisioning updates, installation or deployment.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
fork=$(cd "${1:?path to Poki checkout}" && pwd)
mode=${2:?simulator, external or tunnel}
out=${3:?new scratch directory}
case "$mode" in
  simulator) platform='iOS Simulator'; signing=YES ;;
  external) platform=iOS; signing=YES ;;
  tunnel) export BUILTIN_TUNNEL=1; platform=iOS; signing=NO ;;
  *) exit 2 ;;
esac
if [[ "$mode" != tunnel ]]; then export BUILTIN_TUNNEL=0; fi
# Apply the same release resource checks as the standard Voice build. A clean
# developer signature alone would not catch a stale reader or native update list.
owner=0
if [[ "$mode" == external && -n "${PHONE_OWNER_PROFILE:-}" ]]; then
  owner=1
  node "$here/../scripts/sync-h5-design.mjs" --check
  node "$here/../scripts/sync-h5-shell.mjs" --check
fi
VOICE_DEVICE_BUILD="$mode" "$here/prepare.sh" "$fork" "$out"
cd "$out"
if [[ "$mode" == simulator ]]; then
  test -s libraries/iphonesimulator/libpoki_launcher.a
else
  test -s libraries/iphoneos/libpoki_launcher.a
  test -s libraries/iphoneos/libpoki_codex_voice.a
fi
xcodebuild -project VVoice.xcodeproj -scheme VVoice -configuration Release \
  -destination "generic/platform=$platform" -derivedDataPath "${PHONE_DERIVED_DATA:-$PWD/DD}" -jobs 3 \
  -disableAutomaticPackageResolution -skipPackageUpdates ARCHS=arm64 \
  SWIFT_COMPILATION_MODE=incremental SWIFT_OPTIMIZATION_LEVEL=-Onone DEBUG_INFORMATION_FORMAT=dwarf \
  COMPILER_INDEX_STORE_ENABLE=NO CODE_SIGNING_ALLOWED="$signing" build
if [[ "$owner" == 1 ]]; then
  app="${PHONE_DERIVED_DATA:-$PWD/DD}/Build/Products/Release-iphoneos/VVoice.app"
  python3 "$here/../scripts/verify-release.py" "$app"
  python3 "$here/verify.py" "$app" external --channel "${PHONE_ENGINE_CHANNEL:-stable}" \
    --owner-profile "$PHONE_OWNER_PROFILE"
fi
