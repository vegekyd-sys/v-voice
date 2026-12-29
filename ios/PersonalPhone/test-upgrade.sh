#!/bin/bash
# Use only a dedicated, booted VoiceOne simulator with no production accounts.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
sim=${1:?VoiceOne simulator UDID}
service=${2:?v-iphone service directory}
stable=${3:?stable VVoice.app}
preview=${4:?preview VVoice.app}
python3 "$here/verify.py" "$stable" simulator --channel stable
python3 "$here/verify.py" "$preview" simulator --channel preview
stable_build=$(plutil -extract CFBundleVersion raw "$stable/Info.plist")
preview_build=$(plutil -extract CFBundleVersion raw "$preview/Info.plist")
if [[ -z "$stable_build" || "$stable_build" != "$preview_build" ]]; then
  echo 'Compare the two engine versions on the same Voice build' >&2
  exit 1
fi
node "$here/probe.mjs" "$sim" "$service" "$stable" "$preview" "$stable"
