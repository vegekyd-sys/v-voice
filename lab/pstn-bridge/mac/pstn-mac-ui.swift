// pstn-mac-ui: what the mac-continuity line sees and presses on screen.
//
// macOS 26 routes `tel:` URLs to the Phone app, which asks for confirmation
// in a Notification Center banner (id FACETIME_NOTIFICATION, buttons 呼叫 /
// 取消). This tool reads those surfaces through the Accessibility API and
// presses exactly one named button; it never decides whether to dial. Run it
// from a process that already has Accessibility (e.g. the OpenClaw node), not
// over SSH. Output is JSON on stdout. Build: swiftc -O -swift-version 5.
import AppKit
import ApplicationServices
import CoreAudio
import Foundation

func out(_ obj: Any) {
  let d = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
  FileHandle.standardOutput.write(d); FileHandle.standardOutput.write(Data([10]))
}
func fail(_ code: Int32, _ reason: String, _ extra: [String: Any] = [:]) -> Never {
  var o = extra; o["ok"] = false; o["reason"] = reason; out(o); exit(code)
}
func arg(_ name: String) -> String? { let a = CommandLine.arguments; if let i = a.firstIndex(of: name), i + 1 < a.count { return a[i + 1] }; return nil }

/// Surfaces a Continuity call can appear on. Bundle IDs, not localized names.
let SURFACES = ["com.apple.notificationcenterui": "NotificationCenter", "com.apple.mobilephone": "Phone", "com.apple.FaceTime": "FaceTime"]

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func text(_ v: AnyObject?) -> String? {
  if let s = v as? String { return s.isEmpty ? nil : s }
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}
func children(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func app(_ bundle: String) -> (NSRunningApplication, AXUIElement)? {
  guard let a = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else { return nil }
  let el = AXUIElementCreateApplication(a.processIdentifier)
  AXUIElementSetMessagingTimeout(el, 1.0)
  return (a, el)
}

/// Flattened, compact view: only elements that carry text, an id, or are buttons.
func snapshot() -> [String: Any] {
  guard AXIsProcessTrusted() else { fail(9, "accessibility-missing") }
  var surfaces: [[String: Any]] = []
  for (bundle, name) in SURFACES.sorted(by: { $0.key < $1.key }) {
    guard let (a, root) = app(bundle) else { continue }
    let windows = (attr(root, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    for (wi, w) in windows.enumerated() {
      var elements: [[String: Any]] = []
      func walk(_ el: AXUIElement, _ path: [Int], _ depth: Int) {
        if depth > 30 || elements.count > 1500 { return }
        let role = text(attr(el, kAXRoleAttribute)) ?? ""
        var e: [String: Any] = [:]
        if let v = text(attr(el, kAXIdentifierAttribute)) { e["id"] = v }
        if let v = text(attr(el, kAXDescriptionAttribute)) { e["desc"] = v }
        if let v = text(attr(el, kAXTitleAttribute)) { e["title"] = v }
        if let v = text(attr(el, kAXValueAttribute)) { e["value"] = v }
        if !e.isEmpty || role == "AXButton" { e["role"] = role; e["path"] = path; elements.append(e) }
        for (i, c) in children(el).enumerated() { walk(c, path + [i], depth + 1) }
      }
      walk(w, [wi], 0)
      surfaces.append(["surface": name, "pid": Int(a.processIdentifier), "window": wi, "title": text(attr(w, kAXTitleAttribute)) ?? "", "elements": elements])
    }
  }
  return ["ok": true, "at": Date().timeIntervalSince1970, "surfaces": surfaces]
}

func element(bundle: String, path: [Int]) -> AXUIElement? {
  guard let (_, root) = app(bundle), let first = path.first else { return nil }
  let windows = (attr(root, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  guard first < windows.count else { return nil }
  var el = windows[first]
  for i in path.dropFirst() { let c = children(el); guard i < c.count else { return nil }; el = c[i] }
  return el
}

/// Phone app 视频 menu: 麦克风 / 输出 sections, one checked item each.
func phoneMenu() -> [(section: String, title: String, checked: Bool, el: AXUIElement)] {
  guard let (_, root) = app("com.apple.mobilephone"), let bar = attr(root, kAXMenuBarAttribute) else { return [] }
  let barEl = bar as! AXUIElement
  guard let video = children(barEl).first(where: { text(attr($0, kAXTitleAttribute)) == "视频" || text(attr($0, kAXTitleAttribute)) == "Video" }),
        let menu = children(video).first else { return [] }
  var section = "", items: [(String, String, Bool, AXUIElement)] = []
  for mi in children(menu) {
    let t = text(attr(mi, kAXTitleAttribute)) ?? ""
    if ["麦克风", "Microphone", "输出", "Output"].contains(t) { section = ["麦克风", "Microphone"].contains(t) ? "mic" : "output"; continue }
    if t.isEmpty { section = ""; continue }
    if !section.isEmpty { items.append((section, t, text(attr(mi, kAXMenuItemMarkCharAttribute)) != nil, mi)) }
  }
  return items
}
func menuState() -> [String: Any] {
  let items = phoneMenu()
  return ["ok": !items.isEmpty, "mic": items.first { $0.section == "mic" && $0.checked }?.title ?? NSNull(),
          "output": items.first { $0.section == "output" && $0.checked }?.title ?? NSNull()]
}

// System default input (Core Audio; no Accessibility needed).
func audioDevices() -> [(id: AudioDeviceID, name: String, inputs: Bool)] {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size)
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / 4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids)
  return ids.map { id in
    var na = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var name: Unmanaged<CFString>?; var s = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    AudioObjectGetPropertyData(id, &na, 0, nil, &s, &name)
    var ca = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
    var cs: UInt32 = 0; AudioObjectGetPropertyDataSize(id, &ca, 0, nil, &cs)
    return (id, (name?.takeRetainedValue() as String?) ?? "?", cs > 0)
  }
}
func defaultInput() -> String {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var id = AudioDeviceID(0); var s = UInt32(4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &id)
  return audioDevices().first { $0.id == id }?.name ?? "?"
}

func defaultOutput() -> String {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var id = AudioDeviceID(0); var s = UInt32(4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &id)
  return audioDevices().first { $0.id == id }?.name ?? "?"
}

/// TelephonyUtilities answers capability questions to any process (call state
/// itself needs an entitlement we do not have; callservicesd rejects it).
func relayStatus() -> [String: Any] {
  _ = dlopen("/System/Library/PrivateFrameworks/TelephonyUtilities.framework/TelephonyUtilities", RTLD_NOW)
  guard let cls: AnyClass = NSClassFromString("TUCallCapabilities") else { return ["ok": false, "reason": "no-telephony-utilities"] }
  RunLoop.main.run(until: Date().addingTimeInterval(1.0))
  typealias FB = @convention(c) (AnyClass, Selector) -> Bool
  typealias FI = @convention(c) (AnyClass, Selector) -> Int32
  typealias FO = @convention(c) (AnyClass, Selector) -> AnyObject?
  func b(_ s: String) -> Any { let sel = NSSelectorFromString(s); guard let m = class_getClassMethod(cls, sel) else { return NSNull() }; return unsafeBitCast(method_getImplementation(m), to: FB.self)(cls, sel) }
  func i(_ s: String) -> Any { let sel = NSSelectorFromString(s); guard let m = class_getClassMethod(cls, sel) else { return NSNull() }; return Int(unsafeBitCast(method_getImplementation(m), to: FI.self)(cls, sel)) }
  let callerSel = NSSelectorFromString("outgoingRelayCallerID")
  let caller = class_getClassMethod(cls, callerSel).flatMap { unsafeBitCast(method_getImplementation($0), to: FO.self)(cls, callerSel) }
  // Never print the caller ID itself: only whether the iPhone reports one and
  // its last four digits, so the host can refuse to dial from the wrong line.
  let digits = caller.map { String(describing: $0).filter(\.isNumber) } ?? ""
  // Which iPhone carried the last relayed call. TUCallCapabilities'
  // outgoingRelayCallerID stayed nil even across successful relay calls on
  // macOS 26.1, and lastKnownOutgoingCallerID went stale; this device id did
  // switch to the SIM's iPhone after its first call (seen 2026-12-16).
  let lastDevice = UserDefaults(suiteName: "com.apple.TelephonyUtilities")?.string(forKey: "kLastKnownOutgoingCallerDeviceIdentifier")
  return ["ok": true, "relayCallingEnabled": b("isRelayCallingEnabled"), "supportsTelephonyRelayCalling": b("supportsTelephonyRelayCalling"),
          "relayCallingAvailability": i("relayCallingAvailability"), "outgoingCallerIdKnown": caller != nil,
          "outgoingCallerIdTail": digits.count >= 4 ? String(digits.suffix(4)) : NSNull(),
          "lastOutgoingDevice": lastDevice ?? NSNull()]
}

switch CommandLine.arguments.dropFirst().first ?? "" {
case "snapshot":
  out(snapshot())
case "watch":
  // One JSON line per change (and at least every 2 s) until stdin closes.
  let interval = Double(arg("--interval-ms") ?? "250")! / 1000
  var last = "", lastAt = Date.distantPast
  Thread.detachNewThread { var b = [UInt8](repeating: 0, count: 64); while read(0, &b, 64) > 0 {}; exit(0) }
  while true {
    var s = snapshot(); let key = String(describing: s["surfaces"]!)
    if key != last || Date().timeIntervalSince(lastAt) >= 2 { s["changed"] = key != last; out(s); last = key; lastAt = Date() }
    Thread.sleep(forTimeInterval: interval)
  }
case "press":
  // Presses one element, and only if it still carries the expected label.
  guard let bundle = SURFACES.first(where: { $0.value == arg("--surface") })?.key, let p = arg("--path"), let expect = arg("--expect") else { fail(2, "usage") }
  let path = p.split(separator: ".").compactMap { Int($0) }
  guard let el = element(bundle: bundle, path: path) else { fail(3, "element-gone") }
  let label = text(attr(el, kAXDescriptionAttribute)) ?? text(attr(el, kAXTitleAttribute)) ?? ""
  guard label == expect else { fail(4, "label-mismatch", ["found": label]) }
  let st = AXUIElementPerformAction(el, kAXPressAction as CFString)
  if st != .success { fail(5, "press-failed", ["status": Int(st.rawValue)]) }
  out(["ok": true, "pressed": label])
case "menu-state":
  out(menuState())
case "select":
  // select --section mic|output --item NAME
  guard let section = arg("--section"), let item = arg("--item") else { fail(2, "usage") }
  guard let it = phoneMenu().first(where: { $0.section == section && $0.title == item }) else { fail(3, "menu-item-missing", ["item": item]) }
  AXUIElementPerformAction(it.el, kAXPressAction as CFString)
  Thread.sleep(forTimeInterval: 0.4)
  out(menuState())
case "default-input":
  // default-input [--set NAME]: the Phone app on 使用系统设置 follows this.
  if let name = arg("--set") {
    guard let d = audioDevices().first(where: { $0.name == name && $0.inputs }) else { fail(3, "input-device-missing", ["device": name]) }
    var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var id = d.id
    let st = AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, 4, &id)
    if st != noErr { fail(5, "set-default-input", ["status": Int(st)]) }
  }
  out(["ok": true, "defaultInput": defaultInput()])
case "default-output":
  // default-output [--set NAME]: the call's output device (and system sounds, so
  // dial tones and alerts follow it rather than the room speaker).
  if let name = arg("--set") {
    guard let d = audioDevices().first(where: { $0.name == name }) else { fail(3, "output-device-missing", ["device": name]) }
    for sel in [kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDefaultSystemOutputDevice] {
      var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      var id = d.id
      let st = AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, 4, &id)
      if st != noErr && sel == kAudioHardwarePropertyDefaultOutputDevice { fail(5, "set-default-output", ["status": Int(st)]) }
    }
  }
  out(["ok": true, "defaultOutput": defaultOutput()])
case "relay-status":
  out(relayStatus())
case "quit-phone":
  // Last-resort hang-up: callservicesd disconnects the calls of a Phone client
  // that goes away ("wantsCallDisconnectionOnInvalidation"), seen in its log.
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.mobilephone")
  for a in apps { if !a.terminate() { a.forceTerminate() } }
  out(["ok": true, "terminated": apps.count])
default:
  FileHandle.standardError.write("usage: pstn-mac-ui snapshot|watch|press|menu-state|select|default-input|default-output|relay-status|quit-phone\n".data(using: .utf8)!)
  exit(2)
}
