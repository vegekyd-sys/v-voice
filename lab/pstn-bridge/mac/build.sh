#!/bin/sh
# Builds the two helpers on the Mac that places the calls (macOS 14.4+, Xcode
# or Command Line Tools). The Info.plist is embedded so macOS can name this
# helper in permission prompts. Ad-hoc signed: every rebuild changes the code
# hash, and macOS asks for Microphone / System Audio Recording again.
set -eu
cd "$(dirname "$0")"
swiftc -O -swift-version 5 pstn-mac-audio.swift -o pstn-mac-audio \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
codesign --force --sign - --identifier ai.versa.v.pstn-mac-audio pstn-mac-audio
# Same signed binary under another name: the loopback check's stand-in call
# app, so a process tap can target it by name (same permissions, same hash).
cp -p pstn-mac-audio pstn-mac-relay
# The UI tool borrows the Accessibility grant of whatever launches it.
swiftc -O -swift-version 5 pstn-mac-ui.swift -o pstn-mac-ui
./pstn-mac-audio preflight
