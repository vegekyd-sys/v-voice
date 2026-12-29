#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
p=$(cd "${1:?path to Poki checkout}" && pwd)
out=${2:?empty scratch directory}
channel=${PHONE_ENGINE_CHANNEL:-stable}
case "$channel" in stable|preview) ;; *) echo "Unknown phone channel" >&2; exit 2 ;; esac
pin=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]]["commit"])' "$here/PersonalPhone/versions.json" "$channel")
[[ $(git -C "$p" rev-parse HEAD) == "$pin" ]] || { echo "Use a separate Poki checkout at $pin"; exit 1; }
git -C "$p" diff --quiet "$pin" -- native/launcher native/codex-voice desktop/core native/patches || {
  echo "Use libraries built from the pinned launcher and Codex sources" >&2
  exit 1
}
mkdir -p "$out"
cd "$out"
if [[ ! -f .one-scratch ]]; then
  [[ -z "$(ls -A)" ]] || { echo "Use a new directory"; exit 1; }
  echo "$pin" > .one-scratch
elif [[ $(cat .one-scratch) != "$pin" ]]; then
  echo "Use separate scratch directories for each revision" >&2
  exit 1
fi
git -C "$p" archive "$pin" native/ios-app native/ios native/launcher/include native/codex-voice/poki_codex_voice.h native/ios-gym/check src/data/voice-behavior-spec.json LICENSE BRAND.md THIRD_PARTY_NOTICES.md | tar xf -
mkdir -p Notices libraries/{iphoneos,iphonesimulator}
cp LICENSE Notices/Poki-AGPL-3.0.txt
cp BRAND.md THIRD_PARTY_NOTICES.md Notices/
cp -R "$here"/{VVoice,VVoiceCore,VVoice.xcodeproj,project.yml,PersonalPhone} .
cp native/codex-voice/poki_codex_voice.h native/launcher/include/
ln -sf "$p/native/launcher/target/aarch64-apple-ios/release/libpoki_launcher.a" libraries/iphoneos/
ln -sf "$p/build/codex-voice/aarch64-apple-ios/target/aarch64-apple-ios/release/libpoki_codex_voice.a" libraries/iphoneos/
ln -sf "${SIM_LIB:-$p/native/launcher/target/aarch64-apple-ios-sim/release/libpoki_launcher.a}" libraries/iphonesimulator/
mkdir -p EngineResources
cp -R native/ios-app/Shared/{Fonts,*.xcstrings} native/ios-app/Poki/Chat/Harness/agent-system.md EngineResources/
cp PersonalPhone/PersonalVAuthorization.swift native/ios-app/Poki/Sessions/
cp PersonalPhone/PersonalVAuthorizationTests.swift native/ios-app/PokiTests/
git apply --no-index --check PersonalPhone/owner-handoff.patch
git apply --no-index PersonalPhone/owner-handoff.patch
ruby PersonalPhone/project.rb
python3 PersonalPhone/adapt.py
xcodegen generate -s One.json
python3 - <<'PINS'
import json
from pathlib import Path
from sys import exit
pins = json.loads(Path('PersonalPhone/Package.resolved').read_text())
upstream = json.loads(Path('native/ios-app/Poki.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved').read_text())
pi = next(p for p in upstream['pins'] if p['identity'] == 'piswift')
project = json.loads(Path('One.json').read_text())
if pi['state']['revision'] != project['packages']['PiSwift']['revision']:
    exit('PiSwift lock mismatch')
for i, package in enumerate(pins['pins']):
    if package['identity'] == 'piswift':
        pins['pins'][i] = pi
target = Path('VVoice.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved')
target.parent.mkdir(parents=True, exist_ok=True)
target.write_text(json.dumps(pins, indent=2) + '\n')
PINS
