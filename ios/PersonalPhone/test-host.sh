#!/bin/bash
# Run the Voice integration suite against the combined host on a disposable simulator.
# No owner profile, live audio trials, provider API or shared lab are needed.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
sim=${1:?VoiceOne simulator UDID}
project=$(cd "${2:?generated simulator project}" && pwd)
dd=$(cd "${3:?simulator derived data}" && pwd)
cd "$root"
python3 - "$sim" "$project" <<'PY'
import json, pathlib, plistlib, subprocess, sys
sid, project = sys.argv[1], pathlib.Path(sys.argv[2])
devices = json.loads(subprocess.check_output(['xcrun','simctl','list','devices','booted','-j']))['devices']
if not any(d['udid'] == sid and d['name'].startswith('VoiceOne-') for group in devices.values() for d in group):
    sys.exit('Use an isolated booted VoiceOne- simulator')
info = plistlib.loads((project/'VVoice/Info.plist').read_bytes())
if not (project/'.one-scratch').is_file() or info.get('VoiceHardwareReview') or info.get('PersonalRelayHost') or info.get('PokiPersonalVKey'):
    sys.exit('This test requires an unconfigured simulator build')
if b'nz.zheha.poki' in subprocess.check_output(['xcrun','simctl','listapps',sid]):
    sys.exit('Use a clean simulator without Poki')
PY
test -d node_modules/ws || { echo "Run npm ci in the Voice worktree first"; exit 1; }
mkdir -p "$dd/VoiceFixtures"
fixtures=()
end_fixtures() {
  for pid in "${fixtures[@]:-}"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
}
trap end_fixtures EXIT
read -r port shared gpt <<<"$(python3 - <<'PY'
import socket
sockets = [socket.socket() for _ in range(3)]
for sock in sockets: sock.bind(('127.0.0.1',0))
print(*(sock.getsockname()[1] for sock in sockets))
PY
)"
start_fixture() {
  local script="$1" test_port="$2"
  env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" VVOICE_FIXTURE_PORT="$port" \
    VVOICE_SHARED_FIXTURE_PORT="$shared" VVOICE_GPT_FIXTURE_PORT="$gpt" \
    node "ios/scripts/$script.mjs" >"$dd/VoiceFixtures/$script.log" 2>&1 &
  local pid=$!
  fixtures+=("$pid")
  for _ in {1..100}; do
    kill -0 "$pid" || return 1
    if curl --noproxy '*' --silent --fail --max-time 1 "http://127.0.0.1:$test_port/fixture/state" >/dev/null; then return; fi
    sleep 0.1
  done
  echo "Fixture unavailable: $script" >&2
  return 1
}
start_fixture fixture-server "$port"
start_fixture shared-duplex-fixture "$shared"
start_fixture shared-gpt-fixture "$gpt"
cd "$project"
# As in ios/scripts/test-native.sh the app must already be installed on this simulator.
# Never change a device or the Mac's microphone permission.
xcrun simctl get_app_container "$sim" com.versa.vvoice app >/dev/null
xcrun simctl privacy "$sim" grant microphone com.versa.vvoice
env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" USER="$USER" \
  TEST_RUNNER_VVOICE_FIXTURE_PORT="$port" TEST_RUNNER_VVOICE_SHARED_FIXTURE_PORT="$shared" \
  TEST_RUNNER_VVOICE_GPT_FIXTURE_PORT="$gpt" \
  xcodebuild -project VVoice.xcodeproj -scheme VVoice -configuration Debug \
    -destination "platform=iOS Simulator,id=$sim" -derivedDataPath "$dd" -jobs 3 \
    -disableAutomaticPackageResolution -skipPackageUpdates -parallel-testing-enabled NO \
    -collect-test-diagnostics never ARCHS=arm64 SWIFT_COMPILATION_MODE=incremental \
    ENABLE_TESTABILITY=YES SWIFT_OPTIMIZATION_LEVEL=-Onone COMPILER_INDEX_STORE_ENABLE=NO \
    DEBUG_INFORMATION_FORMAT=dwarf VVOICE_PUBLIC_SERVICE_URL="https://127.0.0.1:$port/voice/" test
