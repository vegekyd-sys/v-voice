"""Check immutable Poki versions. Fetching tags is opt-in and never edits either source tree."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

VERSION = re.compile(r"app-(\d+)\.(\d+)\.(\d+)(?:-(prealpha|alpha|beta|rc)\.(\d+))?")
CHANNELS = ("stable", "preview")
SURFACES = (
    "LICENSE", "BRAND.md", "THIRD_PARTY_NOTICES.md", "native/ios-app/project-base.yml", "native/ios-app/project.yml",
    "native/ios-app/Poki.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved",
    # PhoneEngine compiles Poki and Shared recursively. A hand-written list of
    # subfolders silently missed upstream audio and automation changes.
    "native/ios-app/VERSION", "native/ios-app/Poki", "native/ios-app/Shared",
    "native/ios", "native/patches", "native/launcher", "native/codex-voice",
    "native/ios-gym/check", "desktop/core", "src/data/voice-behavior-spec.json",
)


def classify(tag):
    match = VERSION.fullmatch(tag)
    if not match:
        return None
    major, minor, patch, stage, number = match.groups()
    order = ("prealpha", "alpha", "beta", "rc", None).index(stage)
    return ("preview" if stage else "stable",
            (int(major), int(minor), int(patch), order, int(number or 0)))


def find_latest(tags):
    choices = {channel: [] for channel in CHANNELS}
    for tag in tags:
        parsed = classify(tag)
        if parsed:
            channel, order = parsed
            choices[channel].append((order, tag))
    if not all(choices.values()):
        raise ValueError("Missing versioned stable or preview tag")
    return {name: max(items)[1] for name, items in choices.items()}


def check(repo, pins, refresh=False):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()

    def commit(tag):
        return git("rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")

    if set(pins) != set(CHANNELS):
        raise ValueError("Expected exactly two channels")
    for channel, pin in pins.items():
        parsed = classify(pin["tag"])
        if not parsed or parsed[0] != channel or not re.fullmatch(r"[0-9a-f]{40}", pin["commit"]):
            raise ValueError(f"Invalid pin for {channel}")
    if refresh:
        # Compare only published version tags. Do not follow the moving latest aliases,
        # overwrite an existing tag, or switch any worktree to newly fetched code.
        prefix = "refs/tags/"
        tags = {}
        for row in git("ls-remote", "--refs", "--tags", "origin", "refs/tags/app-*").splitlines():
            ref_id, ref = row.split("\t")
            tag = ref.removeprefix(prefix)
            if classify(tag):
                tags[tag] = ref_id
        latest = find_latest(tags)
        required = sorted(set(latest.values()) | {p["tag"] for p in pins.values()})
        if not all(tag in tags for tag in required):
            raise ValueError("A pinned release disappeared from the remote")
        git("fetch", "--atomic", "--no-tags", "--no-write-fetch-head", "origin",
            *(f"{prefix}{tag}:{prefix}{tag}" for tag in required))
        for tag in required:
            if git("rev-parse", prefix + tag) != tags[tag]:
                raise ValueError(f"Remote tag changed while fetching {tag}")
    else:
        latest = find_latest(git("tag", "-l", "app-*").splitlines())

    rows = {}
    for channel in CHANNELS:
        pin = pins[channel]
        current = pin["commit"]
        if commit(pin["tag"]) != current:
            raise ValueError(f"Review tag mismatch for {pin['tag']}")
        newest = latest[channel]
        target = commit(newest)
        if classify(newest)[1] < classify(pin["tag"])[1]:
            raise ValueError(f"Published {channel} is behind the pin")
        files = git("diff", "--name-only", current, target, "--", *SURFACES).splitlines()
        rows[channel] = {"pin": pin["tag"], "current": current, "latest": newest, "target": target,
                         "update": current != target, "changed": files,
                         "summary": git("diff", "--shortstat", current, target, "--", *SURFACES)}
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path, help="dedicated Poki mirror")
    parser.add_argument("--fetch", action="store_true", help="compare and fetch version tags from origin")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--require-current", action="store_true", help="exit 3 if a newer upstream revision needs review")
    args = parser.parse_args()
    pins = json.loads(Path(__file__).with_name("versions.json").read_text())
    try:
        result = check(args.repo, pins, args.fetch)
    except (ValueError, subprocess.CalledProcessError) as e:
        sys.exit(str(e))
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        for channel, row in result.items():
            print(f"{channel}: {row['pin']} -> {row['latest']} ({row['target']})")
            if row["update"]:
                print(row["summary"])
                print("\n".join(row["changed"]))
    if args.require_current and any(row["update"] for row in result.values()):
        sys.exit(3)


if __name__ == "__main__":
    main()
