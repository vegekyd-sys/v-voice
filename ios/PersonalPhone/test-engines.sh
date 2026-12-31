#!/bin/bash
# Rebuild both reviewed revisions, exercise real local relay handshakes, and roll back in place.
# No upstream tag is selected here. No physical device, owner configuration or external model.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
sim=${1:?Booted VoiceOne simulator UDID}
service=$(cd "${2:?local v-iphone service}" && pwd)
stable=$(cd "${3:?pinned stable checkout with simulator launcher}" && pwd)
preview=$(cd "${4:?pinned preview checkout with simulator launcher}" && pwd)
root=${5:?dedicated build directory}
if [[ -n ${PHONE_OWNER_PROFILE:-} || -n ${PHONE_HARDWARE_REVIEW:-} || -n ${SIM_LIB:-} ]]; then
  echo "Unset owner, review and shared library overrides for this simulator check" >&2
  exit 2
fi
mkdir -p "$root"
root=$(cd "$root" && pwd)
test -f "$service/lib/poki-relay.mjs"
python3 -B "$here/test-upstream.py"
apps=()
for channel in stable preview; do
  if [[ "$channel" == stable ]]; then
    source_dir="$stable"
    lib=${STABLE_SIM_LIB:-}
    dd=${STABLE_DERIVED_DATA:-$root/stable/DD}
  else
    source_dir="$preview"
    lib=${PREVIEW_SIM_LIB:-}
    dd=${PREVIEW_DERIVED_DATA:-$root/preview/DD}
  fi
  if [[ "$dd" != /* || ( -n "$lib" && "$lib" != /* ) ]]; then
    echo "Use absolute paths for per-version build caches and libraries" >&2
    exit 2
  fi
  if [[ "$channel" == preview && "$dd" == "$stable_dd" ]]; then
    echo "Keep different revisions in separate caches" >&2
    exit 2
  fi
  if [[ "$channel" == stable ]]; then stable_dd="$dd"; fi
  out="$root/$channel"
  echo "Building $channel for the simulator"
  PHONE_ENGINE_CHANNEL="$channel" PHONE_DERIVED_DATA="$dd" SIM_LIB="$lib" \
    "$here/build.sh" "$source_dir" simulator "$out"
  python3 -B "$here/Tests/test-launcher-events.py" "$out"
  apps+=("$dd/Build/Products/Release-iphonesimulator/VVoice.app")
  swift test -j 3 --package-path "$out/native/ios/PokiCore" --scratch-path "$out/SwiftTests" \
    --filter 'VoiceForegroundTests|VoiceReadBudgetTests|VoiceKeypadTests'
done
"$here/test-auth.sh" "$root/preview"
"$here/test-upgrade.sh" "$sim" "$service" "${apps[@]}"
