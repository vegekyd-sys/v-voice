"""Inspect an unbound build or verify its two public settings against the selected owner profile."""
import argparse
from datetime import datetime, timezone
from pathlib import Path
import json
import plistlib
import subprocess


def plist(path):
    return plistlib.loads(path.read_bytes())


def require(condition, description):
    if not condition:
        raise SystemExit(f"FAIL {description}")
    print(f"PASS {description}")


parser = argparse.ArgumentParser()
parser.add_argument("app", type=Path)
parser.add_argument("mode", choices=["external", "simulator", "tunnel"])
versions = json.loads(Path(__file__).with_name("versions.json").read_text())
parser.add_argument("--channel", choices=versions, default="stable")
parser.add_argument("--owner-profile", type=Path)
parser.add_argument("--upgrade-from", type=Path, help="verify private in-place upgrade and signed rollback baseline")
parser.add_argument("--build", help="reject anything other than this CFBundleVersion")
parser.add_argument("--hardware-review", action="store_true", help="expect the isolated Calculator harness")
options = parser.parse_args()
app = options.app
info = plist(app / "Info.plist")
bundle = "com.versa.vvoice"
platform = "iphonesimulator" if options.mode == "simulator" else "iphoneos"
require(info.get("DTPlatformName") == platform, "target platform " + platform)
if options.build:
    require(info.get("CFBundleVersion") == options.build, "requested build " + options.build)
require(info.get("PersonalPhoneRevision") == versions[options.channel]["commit"], versions[options.channel]["tag"])
require(info["CFBundleIdentifier"] == bundle, "Voice application identity")
binary = app / info["CFBundleExecutable"]
review = options.hardware_review
require(not review or (options.mode == "external" and not options.owner_profile), "separate review and owner builds")
require(info.get("VoiceHardwareReview") is review and (b"VOICE_CALCULATOR_REVIEW" in binary.read_bytes()) == review,
        "Calculator test switch present only in an explicit hardware review")
if options.owner_profile:
    profile = json.loads(options.owner_profile.read_text())
    require(options.mode == "external" and info.get("VoiceHardwareReview") is False
            and set(profile) == {"host", "verification"} and len(profile["verification"]) == 43
            and info.get("PokiPersonalVKey") == profile["verification"]
            and info.get("PersonalRelayHost") == profile["host"]
            and info.get("CFBundleDisplayName") == "V Voice", "owner host and verification key pinned")
else:
    require(not info.get("PokiPersonalVKey") and not info.get("PersonalRelayHost"), "remote control unconfigured")
    require(info.get("CFBundleDisplayName") == "V Voice · 个人测试", "clearly identified private test build")
require({s for group in info["CFBundleURLTypes"] for s in group["CFBundleURLSchemes"]} == {"vvoice"}, "Voice URL scheme only")
require(set(info["UIBackgroundModes"]) == {"location", "audio"} and not info.get("UIFileSharingEnabled"),
        "no additional background modes or document sharing")
require((app / "H5Shell/index.html").exists() and (app / "agent-system.md").exists(), "Voice UI and local task resources")
require(len(list(app.rglob("WebRTC.framework"))) == 1, "one WebRTC framework")
expected = {bundle + ".activity"}
if options.mode == "tunnel":
    expected.add(bundle + ".tunnel")
plugins = list((app / "PlugIns").glob("*.appex"))
require({plist(p / "Info.plist")["CFBundleIdentifier"] for p in plugins} == expected, "embedded extensions")
require(not list(app.rglob("*.app")), "no nested applications")
require(all((app / f).exists() for f in ["Poki-AGPL-3.0.txt", "THIRD_PARTY_NOTICES.md", "BRAND.md"]),
        "upstream license and notices")
forbidden_art = {"pokiface.png", "launchbear.png", "pokibear.usdz", "poki-icon.png", "poki-app-icon.png",
                 "poki-app-icon-dark.png", "activitybears", "bear", "launchart", "appicons", "proxyicons", "providericons"}
require(not any(item.name.lower() in forbidden_art for item in app.rglob("*")), "no upstream mascot or icon files")
actions = json.loads((app / "Metadata.appintents/extract.actionsdata").read_bytes())["actions"]
visible = {name for name, value in actions.items() if value.get("isDiscoverable")}
require(visible == {"EndVIntent", "IslandEndIntent", "IslandLayoutIntent", "IslandMuteIntent",
                    "MuteVIntent", "OpenVIntent", "TalkToVIntent"}, "only Voice actions are discoverable")
deps = subprocess.check_output(["otool", "-L", binary], text=True)
require("WebRTC.framework" in deps and "Poki" not in deps, "no external Poki runtime")
if options.mode != "simulator":
    device_bytes = binary.read_bytes()
    require(all(marker not in device_bytes for marker in (
        b"--phone-standby-review", b"PHONE_TEST_PUBLIC_KEY", b"VVOICE_TRIP_SIM", b"test.vvoice.local.chat",
        b"fixture: read itinerary", b"standby-receipts.json")), "no simulator probes or test actions on device")
    symbols = subprocess.check_output(["nm", "-gU", binary])
    require(all(symbol in symbols for symbol in [b"_poki_launcher_start", b"_OBJC_CLASS_$_PKInProcess",
                                                 b"_poki_codex_start", b"$s8PokiCore"]),
            "native launcher, automation, subscription and relay linked")
if options.mode == "external":
    subprocess.run(["codesign", "--verify", "--strict", "--deep", app], check=True)
    for target in [app, *plugins]:
        entitlements = plistlib.loads(subprocess.check_output(
            ["codesign", "-d", "--entitlements", ":-", target], stderr=subprocess.DEVNULL))
        ident = plist(target / "Info.plist")["CFBundleIdentifier"]
        require(entitlements["application-identifier"] == "E6YTL27QWA." + ident and entitlements["get-task-allow"],
                f"development signature {ident}")
        require(set(entitlements["keychain-access-groups"]) == {"E6YTL27QWA." + ident, "E6YTL27QWA." + bundle + ".usage"},
                "existing Keychain groups")

if options.upgrade_from:
    previous = options.upgrade_from
    require(options.owner_profile and options.mode == "external", "upgrade check requires the owner package")
    subprocess.run(["codesign", "--verify", "--strict", "--deep", previous], check=True)
    before = plist(previous / "Info.plist")
    require(int(before["CFBundleVersion"]) < int(info["CFBundleVersion"]), "newer build than signed rollback")
    pinned = ("CFBundleIdentifier", "DTPlatformName", "VVoiceUsageAccessGroup", "VVoicePublicServiceURL",
              "PokiPersonalVKey", "PersonalRelayHost", "UIBackgroundModes", "CFBundleURLTypes", "MinimumOSVersion")
    require(all(before.get(key) == info.get(key) and before.get(key) for key in pinned),
            "same Voice and relay identity, service, schemes, and background modes")
    def permissions(data):
        return {k: v for k, v in data.items() if k.startswith("NS") and k.endswith("UsageDescription")}
    require(permissions(info) == permissions(before), "unchanged privacy permission declarations")
    def provision(package):
        profile = plistlib.loads(subprocess.check_output(
            ["security", "cms", "-D", "-i", package / "embedded.mobileprovision"], stderr=subprocess.DEVNULL))
        require(profile["ExpirationDate"].replace(tzinfo=timezone.utc) > datetime.now(timezone.utc),
                "valid local profile date " + package.name)
        return profile

    def signature_details(package):
        return plistlib.loads(subprocess.check_output(
            ["codesign", "-d", "--entitlements", ":-", package], stderr=subprocess.DEVNULL))
    require({p.name for p in plugins} == {p.name for p in (previous / "PlugIns").glob("*.appex")},
            "same extensions")
    for target in [app, *plugins]:
        prior = previous / target.relative_to(app)
        require(signature_details(prior) == signature_details(target), "matching signed entitlements " + target.name)
        old_profile, new_profile = provision(prior), provision(target)
        devices = set(old_profile.get("ProvisionedDevices", []))
        require(bool(devices) and devices.issubset(new_profile.get("ProvisionedDevices", [])),
                "rollback devices still included in development profile " + target.name)
        require(old_profile["TeamIdentifier"] == new_profile["TeamIdentifier"] and
                set(old_profile["DeveloperCertificates"]).intersection(new_profile["DeveloperCertificates"]),
                "shared development team and signing certificate in profiles " + target.name)
