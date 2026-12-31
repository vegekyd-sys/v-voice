"""Build the simulator-only foreground client in an empty temp folder."""
from pathlib import Path
import json
import plistlib
import subprocess
import sys
import tempfile

def run(*cmd):
    return subprocess.check_output(cmd, text=True).strip()

device, = sys.argv[1:]
devices = json.loads(run("xcrun", "simctl", "list", "devices", "booted", "-j"))["devices"]
assert any(d["udid"] == device and d["name"].startswith("VoiceOne-Background-")
           for group in devices.values() for d in group)
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp) / "ChatFixture.app"
    folder.mkdir()
    info = dict(CFBundleExecutable="ChatFixture", CFBundleIdentifier="test.vvoice.local.chat",
                CFBundleDisplayName="模拟聊天", CFBundleName="ChatFixture", CFBundlePackageType="APPL",
                CFBundleVersion="1", CFBundleShortVersionString="1.0", CFBundleInfoDictionaryVersion="6.0",
                MinimumOSVersion="26.0", UILaunchScreen={}, UIDeviceFamily=[1], LSRequiresIPhoneOS=True,
                CFBundleSupportedPlatforms=["iPhoneSimulator"],
                UIApplicationSceneManifest={"UIApplicationSupportsMultipleScenes": False},
                UISupportedInterfaceOrientations=["UIInterfaceOrientationPortrait"])
    (folder / "Info.plist").write_bytes(plistlib.dumps(info))
    sdk = run("xcrun", "--sdk", "iphonesimulator", "--show-sdk-path")
    run("xcrun", "--sdk", "iphonesimulator", "swiftc", "-j", "2", "-target", "arm64-apple-ios26.0-simulator",
        "-sdk", sdk, "-parse-as-library", Path(__file__).with_name("ChatFixture.swift"), "-o", folder / "ChatFixture")
    run("codesign", "--force", "--sign", "-", folder)
    run("xcrun", "simctl", "install", device, folder)
