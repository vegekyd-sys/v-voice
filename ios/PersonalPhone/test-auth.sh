#!/bin/bash
# Compile the pinned phone's authorization tests with a disposable user defaults suite.
set -eu
source_dir="${1:?prepared candidate directory}/native/ios-app"
dir=$(mktemp -d)
mkdir -p "$dir/Sources/Poki" "$dir/Tests/PokiTests"
cp "$source_dir/Poki/Sessions/PersonalVAuthorization.swift" "$dir/Sources/Poki/"
cp "$source_dir/PokiTests/PersonalVAuthorizationTests.swift" "$dir/Tests/PokiTests/"
cat >"$dir/Package.swift" <<'SWIFT'
// swift-tools-version: 5.10
import PackageDescription
let package = Package(name: "Poki", platforms: [.macOS(.v14)], targets: [
    .target(name: "Poki"),
    .testTarget(name: "PokiTests", dependencies: ["Poki"])
])
SWIFT
swift test -j 2 --package-path "$dir"
