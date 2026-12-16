// pstn-mac-audio: the audio half of the mac-continuity phone line.
//
// The Mac places the call through a nearby iPhone (Continuity "Calls from
// iPhone"); the call's audio is played and recorded by macOS. This helper only
// moves PCM between that call and the bridge:
//
//   uplink   (callee -> V):  Core Audio process tap on the call process output
//                            -> mono s16le at --rate on stdout
//   downlink (V -> callee):  mono s16le at --rate on stdin -> "BlackHole 2ch"
//                            output; the Phone app uses BlackHole as its mic
//
// Status, levels and errors are JSON lines on stderr. Nothing here dials,
// hangs up or decides call state. Build: swiftc -O -swift-version 5 (macOS 14.4+).
import AVFoundation
import AudioToolbox
import CoreAudio
import Darwin
import Foundation

// MARK: - output

let errLock = NSLock()
func emit(_ obj: [String: Any]) {
  var o = obj
  o["t"] = (Date().timeIntervalSince1970 * 1000).rounded() / 1000
  guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return }
  errLock.lock(); FileHandle.standardError.write(d); FileHandle.standardError.write(Data([10])); errLock.unlock()
}
func fail(_ code: Int32, _ reason: String, _ extra: [String: Any] = [:]) -> Never {
  var o = extra; o["type"] = "error"; o["reason"] = reason; emit(o); exit(code)
}
func printJSON(_ obj: Any) {
  let d = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .prettyPrinted])
  FileHandle.standardOutput.write(d); FileHandle.standardOutput.write(Data([10]))
}

// MARK: - Core Audio properties

let systemObject = AudioObjectID(kAudioObjectSystemObject)
func addr(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}
func readArray<T>(_ obj: AudioObjectID, _ a: AudioObjectPropertyAddress) -> [T] {
  var a = a, size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(obj, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
  let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16); defer { raw.deallocate() }
  guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, raw) == noErr else { return [] }
  let n = Int(size) / MemoryLayout<T>.stride
  return Array(UnsafeBufferPointer(start: raw.bindMemory(to: T.self, capacity: n), count: n))
}
func readValue<T>(_ obj: AudioObjectID, _ a: AudioObjectPropertyAddress, _ initial: T) -> T? {
  var a = a, v = initial, size = UInt32(MemoryLayout<T>.size)
  return AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr ? v : nil
}
func readString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
  var a = addr(sel), v: Unmanaged<CFString>? = nil, size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr, let s = v else { return nil }
  return s.takeRetainedValue() as String
}

struct Device { let id: AudioDeviceID; let name: String; let uid: String; let inputs: Int; let outputs: Int; let rate: Double }
func channels(_ id: AudioDeviceID, input: Bool) -> Int {
  var a = addr(kAudioDevicePropertyStreamConfiguration, input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput), size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr, size > 0 else { return 0 }
  let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16); defer { raw.deallocate() }
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, raw) == noErr else { return 0 }
  return UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self)).reduce(0) { $0 + Int($1.mNumberChannels) }
}
func devices() -> [Device] {
  let ids: [AudioDeviceID] = readArray(systemObject, addr(kAudioHardwarePropertyDevices))
  return ids.map { id in
    Device(id: id, name: readString(id, kAudioObjectPropertyName) ?? "?", uid: readString(id, kAudioDevicePropertyDeviceUID) ?? "",
           inputs: channels(id, input: true), outputs: channels(id, input: false),
           rate: readValue(id, addr(kAudioDevicePropertyNominalSampleRate), Float64(0)) ?? 0)
  }
}
func device(named name: String) -> Device? { devices().first { $0.name == name } }
func defaultDevice(_ sel: AudioObjectPropertySelector) -> AudioDeviceID { readValue(systemObject, addr(sel), AudioDeviceID(0)) ?? 0 }
/// Frames between handing audio to a device and it leaving that device, per direction.
func deviceLatencyFrames(_ id: AudioDeviceID, input: Bool) -> Int {
  let scope = input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput
  let lat = readValue(id, addr(kAudioDevicePropertyLatency, scope), UInt32(0)) ?? 0
  let safety = readValue(id, addr(kAudioDevicePropertySafetyOffset, scope), UInt32(0)) ?? 0
  let buffer = readValue(id, addr(kAudioDevicePropertyBufferFrameSize, scope), UInt32(0)) ?? 0
  let streams: [AudioStreamID] = readArray(id, addr(kAudioDevicePropertyStreams, scope))
  let streamLat = streams.first.flatMap { readValue($0, addr(kAudioStreamPropertyLatency), UInt32(0)) } ?? 0
  return Int(lat + safety + buffer + streamLat)
}

struct AudioProcess { let obj: AudioObjectID; let pid: pid_t; let name: String; let bundle: String; let input: Bool; let output: Bool }
func processName(_ pid: pid_t) -> String {
  var buf = [CChar](repeating: 0, count: 4096)
  guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return "" }
  return URL(fileURLWithPath: String(cString: buf)).lastPathComponent
}
func audioProcesses() -> [AudioProcess] {
  let ids: [AudioObjectID] = readArray(systemObject, addr(kAudioHardwarePropertyProcessObjectList))
  return ids.map { o in
    let pid = readValue(o, addr(kAudioProcessPropertyPID), pid_t(0)) ?? 0
    return AudioProcess(obj: o, pid: pid, name: processName(pid), bundle: readString(o, kAudioProcessPropertyBundleID) ?? "",
                        input: (readValue(o, addr(kAudioProcessPropertyIsRunningInput), UInt32(0)) ?? 0) != 0,
                        output: (readValue(o, addr(kAudioProcessPropertyIsRunningOutput), UInt32(0)) ?? 0) != 0)
  }
}
func processObject(pid: pid_t) -> AudioObjectID? {
  var a = addr(kAudioHardwarePropertyTranslatePIDToProcessObject), p = pid, obj = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  let st = AudioObjectGetPropertyData(systemObject, &a, UInt32(MemoryLayout<pid_t>.size), &p, &size, &obj)
  return st == noErr && obj != kAudioObjectUnknown ? obj : nil
}

// MARK: - permissions (read-only; never prompts)

/// TCCAccessPreflight answers for the *responsible* process (the app that launched
/// us, e.g. OpenClaw.app, or sshd for SSH) without showing a prompt.
/// 0 = granted, 1 = denied, 2 = not yet asked (a real request would prompt).
func tccPreflight(_ service: String) -> Int {
  guard let h = dlopen("/System/Library/PrivateFrameworks/TCC.framework/TCC", RTLD_NOW), let sym = dlsym(h, "TCCAccessPreflight") else { return -1 }
  typealias F = @convention(c) (CFString, CFDictionary?) -> Int32
  return Int(unsafeBitCast(sym, to: F.self)(service as CFString, nil))
}
func permissions() -> [String: Any] {
  let names = [0: "granted", 1: "denied", 2: "not-asked"]
  let mic = AVCaptureDevice.authorizationStatus(for: .audio)
  return ["audioCapture": names[tccPreflight("kTCCServiceAudioCapture")] ?? "unknown",
          "microphone": names[tccPreflight("kTCCServiceMicrophone")] ?? "unknown",
          "microphoneAV": [0: "not-determined", 1: "restricted", 2: "denied", 3: "authorized"][mic.rawValue] ?? "unknown",
          "accessibility": AXIsProcessTrusted()]
}

// MARK: - PCM plumbing

/// Thread-safe FIFO of Float samples; drops the oldest audio beyond `cap`.
final class FloatFifo {
  private var buf: [Float] = [], lock = os_unfair_lock(), cap: Int
  var capacity: Int { cap }
  private(set) var dropped = 0, underruns = 0, popped = 0
  init(cap: Int) { self.cap = cap; buf.reserveCapacity(cap) }
  func push(_ p: UnsafePointer<Float>, _ n: Int) {
    os_unfair_lock_lock(&lock); buf.append(contentsOf: UnsafeBufferPointer(start: p, count: n))
    if buf.count > cap { dropped += buf.count - cap; buf.removeFirst(buf.count - cap) }
    os_unfair_lock_unlock(&lock)
  }
  func push(_ a: [Float]) { a.withUnsafeBufferPointer { push($0.baseAddress!, $0.count) } }
  /// Fills exactly n samples, zero-padding (and counting an underrun) when short.
  func pop(into out: UnsafeMutablePointer<Float>, _ n: Int, countUnderrun: Bool = true) -> Int {
    os_unfair_lock_lock(&lock); defer { os_unfair_lock_unlock(&lock) }
    let k = min(n, buf.count)
    popped += n
    if k > 0 { buf.withUnsafeBufferPointer { out.update(from: $0.baseAddress!, count: k) }; buf.removeFirst(k) }
    if k < n { out.advanced(by: k).update(repeating: 0, count: n - k); if countUnderrun && k > 0 { underruns += 1 } }
    return k
  }
  func clear() { os_unfair_lock_lock(&lock); buf.removeAll(keepingCapacity: true); os_unfair_lock_unlock(&lock) }
  func drain() -> [Float] { os_unfair_lock_lock(&lock); defer { os_unfair_lock_unlock(&lock) }; let o = buf; buf.removeAll(keepingCapacity: true); return o }
  var count: Int { os_unfair_lock_lock(&lock); defer { os_unfair_lock_unlock(&lock) }; return buf.count }
}

/// Streaming sample-rate converter (AVAudioConverter keeps its filter state across calls).
final class Resampler {
  let from: Double, to: Double, conv: AVAudioConverter, inFmt: AVAudioFormat, outFmt: AVAudioFormat
  init(from: Double, to: Double) {
    self.from = from; self.to = to
    inFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: from, channels: 1, interleaved: false)!
    outFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: to, channels: 1, interleaved: false)!
    conv = AVAudioConverter(from: inFmt, to: outFmt)!
    conv.sampleRateConverterQuality = AVAudioQuality.high.rawValue
  }
  func process(_ input: [Float]) -> [Float] {
    if input.isEmpty { return [] }
    if from == to { return input }
    let inBuf = AVAudioPCMBuffer(pcmFormat: inFmt, frameCapacity: AVAudioFrameCount(input.count))!
    inBuf.frameLength = AVAudioFrameCount(input.count)
    input.withUnsafeBufferPointer { inBuf.floatChannelData![0].update(from: $0.baseAddress!, count: input.count) }
    let cap = AVAudioFrameCount(Double(input.count) * to / from) + 64
    let outBuf = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap)!
    var given = false, err: NSError?
    conv.convert(to: outBuf, error: &err) { _, status in
      if given { status.pointee = .noDataNow; return nil }
      given = true; status.pointee = .haveData; return inBuf
    }
    return Array(UnsafeBufferPointer(start: outBuf.floatChannelData![0], count: Int(outBuf.frameLength)))
  }
}

/// Per-second level report (dBFS) for one direction.
final class Meter {
  let label: String; var sumSq = 0.0, peak: Float = 0, n = 0, total = 0, nonZero = 0, last = Date()
  init(_ label: String) { self.label = label }
  func add(_ s: [Float], extra: () -> [String: Any] = { [:] }) {
    for v in s { sumSq += Double(v * v); peak = max(peak, abs(v)); if v != 0 { nonZero += 1 } }
    n += s.count; total += s.count
    if Date().timeIntervalSince(last) >= 1 {
      let rms = n > 0 ? sqrt(sumSq / Double(n)) : 0
      var o: [String: Any] = ["type": "level", "dir": label, "rmsDbfs": db(rms), "peakDbfs": db(Double(peak)), "samples": n, "nonZero": nonZero]
      for (k, v) in extra() { o[k] = v }
      emit(o); sumSq = 0; peak = 0; n = 0; nonZero = 0; last = Date()
    }
  }
}
func fourcc(_ st: OSStatus) -> String {
  let b = [24, 16, 8, 0].map { UInt8((UInt32(bitPattern: st) >> $0) & 0xff) }
  return b.allSatisfy { $0 >= 32 && $0 < 127 } ? String(bytes: b, encoding: .ascii)! : String(st)
}
func db(_ x: Double) -> Double { x > 0 ? (20 * log10(x) * 10).rounded() / 10 : -999 }

func floatsToS16(_ s: [Float]) -> Data {
  var d = Data(count: s.count * 2)
  d.withUnsafeMutableBytes { raw in
    let p = raw.bindMemory(to: Int16.self)
    for i in 0..<s.count { p[i] = Int16(max(-32768, min(32767, (s[i] * 32767).rounded()))).littleEndian }
  }
  return d
}

/// Copies one IO cycle's audio, mixed to mono, from an AudioBufferList whose
/// streams are Float32 (interleaved or not). `streams` picks which buffers.
func monoFrom(_ abl: UnsafeMutableAudioBufferListPointer, streams: Range<Int>) -> [Float] {
  var out: [Float] = [], channels = 0
  for i in streams where i < abl.count {
    let b = abl[i]; guard let data = b.mData, b.mNumberChannels > 0 else { continue }
    let ch = Int(b.mNumberChannels), frames = Int(b.mDataByteSize) / 4 / ch
    let p = data.assumingMemoryBound(to: Float.self)
    if out.isEmpty { out = [Float](repeating: 0, count: frames) }
    for f in 0..<min(frames, out.count) { var s: Float = 0; for c in 0..<ch { s += p[f * ch + c] }; out[f] += s }
    channels += ch
  }
  if channels > 1 { let k = 1 / Float(channels); for i in 0..<out.count { out[i] *= k } }
  return out
}

// MARK: - downlink: stdin -> device output

final class Player {
  let dev: Device, rate: Double, fifo: FloatFifo, meter = Meter("down"); var unit: AudioUnit?
  var deviceRate: Double, startedAt = Date(), written = 0
  /// Playback waits until `prefillFrames` are queued, and again after running dry,
  /// so a late packet becomes a short pause before a reply instead of clicks inside it.
  let prefillFrames: Int; var primed = false
  init(deviceName: String, rate: Double, maxBufferMs: Int = 2000, prefillMs: Int = 0) {
    guard let d = device(named: deviceName), d.outputs > 0 else { fail(4, "play-device-missing", ["device": deviceName]) }
    // Measured on macOS 26.1: starting output IO on a device that also has
    // inputs (BlackHole) makes coreaudiod request Microphone for this process,
    // even with input IO disabled. Check first so a run never pops a prompt.
    if d.inputs > 0 { requirePermission("microphone") }
    dev = d; self.rate = rate; deviceRate = d.rate
    fifo = FloatFifo(cap: Int(d.rate) * maxBufferMs / 1000)
    prefillFrames = Int(d.rate) * prefillMs / 1000
  }
  /// Drops everything not yet played (the caller's barge-in / reply replaced).
  func flush() { fifo.clear(); primed = false }
  /// An output-only AUHAL. BlackHole also has input streams; a raw IOProc on it
  /// would claim those too, and macOS then treats the helper as recording the
  /// microphone (a permission request). With input IO disabled it only plays.
  func start() {
    var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput,
                                         componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
    guard let comp = AudioComponentFindNext(nil, &desc), AudioComponentInstanceNew(comp, &unit) == noErr, let u = unit else { fail(5, "play-unit") }
    var off: UInt32 = 0, on: UInt32 = 1, id = dev.id
    var fmt = AudioStreamBasicDescription(mSampleRate: deviceRate, mFormatID: kAudioFormatLinearPCM,
                                          mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
                                          mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: UInt32(max(1, min(2, dev.outputs))), mBitsPerChannel: 32, mReserved: 0)
    // Same signal on every output channel. Mono went to channel 1 only, and the
    // call's voice processing (avconferenced's VP aggregate on BlackHole 2ch)
    // sent silence to the callee in that layout (2026-12-16 test calls).
    var cb = AURenderCallbackStruct(inputProc: playerRender, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
    let steps: [(String, OSStatus)] = [
      ("enable-input-off", AudioUnitSetProperty(u, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &off, 4)),
      ("enable-output", AudioUnitSetProperty(u, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &on, 4)),
      ("device", AudioUnitSetProperty(u, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id, UInt32(MemoryLayout<AudioDeviceID>.size))),
      ("format", AudioUnitSetProperty(u, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &fmt, UInt32(MemoryLayout<AudioStreamBasicDescription>.size))),
      ("callback", AudioUnitSetProperty(u, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb, UInt32(MemoryLayout<AURenderCallbackStruct>.size))),
      ("initialize", AudioUnitInitialize(u)),
      ("start", AudioOutputUnitStart(u)),
    ]
    for (step, st) in steps where st != noErr { fail(5, "play-\(step)", ["status": Int(st), "fourcc": fourcc(st)]) }
    startedAt = Date()
    emit(["type": "play.started", "device": dev.name, "deviceRate": deviceRate, "rate": rate,
          "deviceLatencyMs": Double(deviceLatencyFrames(dev.id, input: false)) * 1000 / deviceRate])
  }
  /// Reads s16le mono at `rate` until EOF; converts to the device rate.
  func pump(from fd: Int32 = 0) {
    let rs = Resampler(from: rate, to: deviceRate), chunk = Int(rate) / 50 * 2  // 20 ms
    var pending = Data()
    var raw = [UInt8](repeating: 0, count: 4096)
    while true {
      let n = read(fd, &raw, raw.count)
      if n <= 0 { break }
      pending.append(raw, count: n)
      // Back-pressure for bursty writers (files); live callers pace 20 ms frames.
      while fifo.count > fifo.capacity * 3 / 4 { Thread.sleep(forTimeInterval: 0.005) }
      while pending.count >= chunk {
        let frame = pending.prefix(chunk); pending.removeFirst(chunk)
        let s: [Float] = frame.withUnsafeBytes { b in b.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 } }
        meter.add(s) { ["queuedMs": Double(self.fifo.count) * 1000 / self.deviceRate, "underruns": self.fifo.underruns, "dropped": self.fifo.dropped] }
        fifo.push(rs.process(s)); written += s.count
      }
    }
    // Let what is queued reach the device before reporting the end.
    let until = Date().addingTimeInterval(3)
    while fifo.count > 0 && Date() < until { Thread.sleep(forTimeInterval: 0.01) }
    let wall = Date().timeIntervalSince(startedAt)
    emit(["type": "play.eof", "samples": written, "deviceFramesPulled": fifo.popped, "wallSec": (wall * 1000).rounded() / 1000,
          "measuredDeviceRate": (Double(fifo.popped) / wall).rounded(), "underruns": fifo.underruns, "dropped": fifo.dropped])
  }
  func stop() { if let u = unit { AudioOutputUnitStop(u); AudioUnitUninitialize(u); AudioComponentInstanceDispose(u); unit = nil } }
}
let playerRender: AURenderCallback = { refCon, _, _, _, frames, ioData in
  let p = Unmanaged<Player>.fromOpaque(refCon).takeUnretainedValue()
  guard let ioData = ioData else { return noErr }
  let bufs = UnsafeMutableAudioBufferListPointer(ioData)
  guard let first = bufs.first?.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
  if !p.primed && p.fifo.count < max(p.prefillFrames, 1) {
    first.update(repeating: 0, count: Int(frames))
  } else {
    p.primed = true
    if p.fifo.pop(into: first, Int(frames)) < Int(frames) { p.primed = false }
  }
  for b in bufs.dropFirst() { b.mData?.assumingMemoryBound(to: Float.self).update(from: first, count: Int(frames)) }
  return noErr
}

// MARK: - uplink: process tap (or device input) -> stdout

/// Delivers mono Float32 blocks from an IO source to a converter thread that
/// writes s16le at `rate` to stdout every 20 ms.
final class UplinkWriter {
  let fifo: FloatFifo, rs: Resampler, meter = Meter("up"), rate: Double; var timer: DispatchSourceTimer?
  var out = FileHandle.standardOutput, firstAudioAt: Date?, sent = 0
  init(sourceRate: Double, rate: Double) { self.rate = rate; fifo = FloatFifo(cap: Int(sourceRate) * 2); rs = Resampler(from: sourceRate, to: rate) }
  func start() {
    let t = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "uplink"))
    t.schedule(deadline: .now(), repeating: .milliseconds(20))
    t.setEventHandler { [self] in
      let s = rs.process(fifo.drain()); if s.isEmpty { return }
      meter.add(s) { ["dropped": self.fifo.dropped] }
      out.write(floatsToS16(s)); sent += s.count
    }
    t.resume(); timer = t
  }
}

final class Tap {
  var tapID = AudioObjectID(kAudioObjectUnknown), aggID = AudioObjectID(kAudioObjectUnknown), proc: AudioDeviceIOProcID?
  var writer: UplinkWriter?, describe: [String: Any] = [:]
  /// targets: process object IDs to tap, or empty for "everything except `exclude`".
  init(targets: [AudioObjectID], exclude: [AudioObjectID], mute: Bool, rate: Double) {
    let desc = targets.isEmpty ? CATapDescription(monoGlobalTapButExcludeProcesses: exclude) : CATapDescription(monoMixdownOfProcesses: targets)
    desc.name = "v-pstn-bridge-tap"; desc.isPrivate = true; desc.muteBehavior = mute ? .muted : .unmuted
    var st = AudioHardwareCreateProcessTap(desc, &tapID)
    guard st == noErr else { fail(6, "tap-create", ["status": Int(st)]) }
    var fmt = AudioStreamBasicDescription()
    fmt = readValue(tapID, addr(kAudioTapPropertyFormat), fmt) ?? fmt
    let outDev = defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice)
    guard let outUID = readString(outDev, kAudioDevicePropertyDeviceUID) else { fail(6, "no-output-device") }
    let agg: [String: Any] = [
      kAudioAggregateDeviceNameKey: "v-pstn-bridge-tap", kAudioAggregateDeviceUIDKey: "v-pstn-bridge-tap-\(UUID().uuidString)",
      kAudioAggregateDeviceMainSubDeviceKey: outUID, kAudioAggregateDeviceIsPrivateKey: true, kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: true, kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
      kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
    ]
    st = AudioHardwareCreateAggregateDevice(agg as CFDictionary, &aggID)
    guard st == noErr else { AudioHardwareDestroyProcessTap(tapID); fail(6, "tap-aggregate", ["status": Int(st)]) }
    let w = UplinkWriter(sourceRate: fmt.mSampleRate, rate: rate); writer = w
    let fifo = w.fifo, tapChannels = Int(fmt.mChannelsPerFrame)
    st = AudioDeviceCreateIOProcIDWithBlock(&proc, aggID, nil) { _, inData, _, _, _ in
      // The tap's stream follows any input streams of the main sub-device.
      let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
      guard abl.count > 0 else { return }
      let s = monoFrom(abl, streams: (abl.count - 1)..<abl.count)
      if !s.isEmpty && Int(abl[abl.count - 1].mNumberChannels) == tapChannels { s.withUnsafeBufferPointer { fifo.push($0.baseAddress!, $0.count) } }
    }
    guard st == noErr else { fail(6, "tap-ioproc", ["status": Int(st)]) }
    describe = ["tapRate": fmt.mSampleRate, "tapChannels": tapChannels, "targets": targets.map { Int($0) }, "excluded": exclude.map { Int($0) },
                "mute": mute, "global": targets.isEmpty, "aggregateLatencyMs": Double(deviceLatencyFrames(aggID, input: true)) * 1000 / max(fmt.mSampleRate, 1)]
  }
  func start() {
    writer!.start()
    let st = AudioDeviceStart(aggID, proc)
    guard st == noErr else { fail(7, "tap-start", ["status": Int(st), "fourcc": fourcc(st), "hint": "System Audio Recording permission for this helper"]) }
    var o = describe; o["type"] = "tap.started"; emit(o)
  }
  func stop() {
    if let p = proc { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p); proc = nil }
    if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID); aggID = AudioObjectID(kAudioObjectUnknown) }
    if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID); tapID = AudioObjectID(kAudioObjectUnknown) }
  }
}

/// Device input (e.g. reading BlackHole back for a loopback test) -> stdout.
final class Recorder {
  let dev: Device; var proc: AudioDeviceIOProcID?, writer: UplinkWriter
  init(deviceName: String, rate: Double) {
    guard let d = device(named: deviceName), d.inputs > 0 else { fail(4, "record-device-missing", ["device": deviceName]) }
    dev = d; writer = UplinkWriter(sourceRate: d.rate, rate: rate)
  }
  func start() {
    let fifo = writer.fifo
    let st = AudioDeviceCreateIOProcIDWithBlock(&proc, dev.id, nil) { _, inData, _, _, _ in
      let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
      let s = monoFrom(abl, streams: 0..<abl.count)
      if !s.isEmpty { s.withUnsafeBufferPointer { fifo.push($0.baseAddress!, $0.count) } }
    }
    guard st == noErr else { fail(5, "record-ioproc", ["status": Int(st)]) }
    let started = AudioDeviceStart(dev.id, proc)
    guard started == noErr else { fail(5, "record-device-start", ["status": Int(started), "fourcc": fourcc(started)]) }
    writer.start()
    emit(["type": "record.started", "device": dev.name, "deviceRate": dev.rate,
          "deviceLatencyMs": Double(deviceLatencyFrames(dev.id, input: true)) * 1000 / dev.rate])
  }
}

/// Stand-in for the Phone app in loopback tests: reads one device's input and
/// plays it to another device's output, the way a call reads its mic and plays
/// the far end. Optionally runs the input through macOS voice processing
/// (AUVoiceProcessingIO: echo cancellation / noise suppression / AGC), which is
/// what call apps use on their microphone.
final class Relay {
  let engine = AVAudioEngine()
  init(input: String, output: String, voiceProcessing: Bool) {
    guard let i = device(named: input), let o = device(named: output) else { fail(4, "relay-device-missing") }
    if voiceProcessing { do { try engine.inputNode.setVoiceProcessingEnabled(true) } catch { fail(8, "vpio-enable", ["error": "\(error)"]) } }
    var inID = i.id, outID = o.id
    if let u = engine.inputNode.audioUnit { AudioUnitSetProperty(u, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &inID, UInt32(MemoryLayout<AudioDeviceID>.size)) }
    if let u = engine.outputNode.audioUnit { AudioUnitSetProperty(u, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &outID, UInt32(MemoryLayout<AudioDeviceID>.size)) }
    let fmt = engine.inputNode.outputFormat(forBus: 0)
    engine.connect(engine.inputNode, to: engine.mainMixerNode, format: fmt)
    let meter = Meter("relay-in")
    engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: fmt) { buf, _ in
      meter.add(Array(UnsafeBufferPointer(start: buf.floatChannelData![0], count: Int(buf.frameLength))))
    }
    do { try engine.start() } catch { fail(8, "relay-start", ["error": "\(error)"]) }
    emit(["type": "relay.started", "input": i.name, "output": o.name, "voiceProcessing": voiceProcessing, "format": "\(fmt)"])
  }
}

// MARK: - CLI

func arg(_ name: String) -> String? { let a = CommandLine.arguments; if let i = a.firstIndex(of: name), i + 1 < a.count { return a[i + 1] }; return nil }
func flag(_ name: String) -> Bool { CommandLine.arguments.contains(name) }

/// "global" | "name:avconferenced,name:Phone" | "pid:123" | "bundle:com.apple.mobilephone"
func resolveTapTargets(_ spec: String) -> [AudioObjectID] {
  if spec == "global" { return [] }
  var found: [AudioObjectID] = []
  let procs = audioProcesses()
  for part in spec.split(separator: ",") {
    let kv = part.split(separator: ":", maxSplits: 1).map(String.init); guard kv.count == 2 else { continue }
    for p in procs where (kv[0] == "pid" && String(p.pid) == kv[1]) || (kv[0] == "name" && p.name == kv[1]) || (kv[0] == "bundle" && p.bundle == kv[1]) { found.append(p.obj) }
  }
  if found.isEmpty { fail(3, "tap-target-missing", ["spec": spec, "audioProcesses": procs.map { "\($0.name)(\($0.pid))" }]) }
  return found
}

// Permissions belong to this helper, not to whatever launched it. macOS asks
// the *responsible* process for Microphone / System Audio Recording; a child of
// OpenClaw.app or sshd would otherwise need those granted to the whole parent.
// Re-spawning ourselves with the "disclaim" attribute makes this binary (with
// its embedded Info.plist) responsible for itself, so a grant covers only it.
// stdin/stdout/stderr are inherited, so callers see no difference.
var disclaimedChild: pid_t = 0
func runDisclaimed() {
  guard ProcessInfo.processInfo.environment["V_PSTN_DISCLAIMED"] == nil, !flag("--no-disclaim"),
        let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return }
  typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
  var attr: posix_spawnattr_t? = nil
  posix_spawnattr_init(&attr); _ = unsafeBitCast(sym, to: SetDisclaim.self)(&attr, 1)
  var env = ProcessInfo.processInfo.environment; env["V_PSTN_DISCLAIMED"] = "1"
  let envp = env.map { strdup("\($0)=\($1)") } + [nil], argv = CommandLine.arguments.map { strdup($0) } + [nil]
  var exe = [CChar](repeating: 0, count: 4096); var size = UInt32(exe.count); _NSGetExecutablePath(&exe, &size)
  let rc = posix_spawn(&disclaimedChild, exe, nil, &attr, argv, envp)
  guard rc == 0 else { emit(["type": "warn", "reason": "disclaim-spawn-failed", "rc": Int(rc)]); return }
  // SIGUSR1 (flush unplayed audio) too: left unhandled here it would kill the launcher,
  // and the child with it (2026-12-17 call 7 dropped at the first barge-in).
  for s in [SIGINT, SIGTERM, SIGHUP, SIGUSR1] { signal(s) { sig in kill(disclaimedChild, sig) } }
  var status: Int32 = 0
  while waitpid(disclaimedChild, &status, 0) < 0 && errno == EINTR {}
  exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f))
}
/// A disclaimed child must not outlive its launcher (a dangling tap would keep
/// capturing call audio, a dangling player would keep feeding the call mic).
func exitWithParent() {
  let parent = getppid()
  let t = DispatchSource.makeTimerSource(queue: .global()); t.schedule(deadline: .now() + 1, repeating: 1)
  t.setEventHandler { if getppid() != parent { emit(["type": "stopped", "reason": "parent-gone"]); exit(0) } }
  t.resume(); _ = Unmanaged.passRetained(t)
}

/// Refuses to start IO that macOS would turn into a permission prompt. Only
/// `request-permissions` (run with Tianyi present) may ask.
func requirePermission(_ key: String) {
  let state = permissions()[key] as? String ?? "unknown"
  if state != "granted" { fail(9, "permission-missing", ["permission": key, "state": state, "fix": "run `pstn-mac-audio request-permissions` with someone at the Mac and click 允许"]) }
}

let command = CommandLine.arguments.dropFirst().first ?? "help"
let rate = Double(arg("--rate") ?? "8000")!
signal(SIGPIPE, SIG_IGN)
if ["preflight", "request-permissions", "duplex", "tap", "play", "record", "relay"].contains(command) { runDisclaimed(); exitWithParent() }

switch command {
case "preflight":
  let defIn = defaultDevice(kAudioHardwarePropertyDefaultInputDevice), defOut = defaultDevice(kAudioHardwarePropertyDefaultOutputDevice)
  let bh = device(named: arg("--play-device") ?? "BlackHole 2ch")
  printJSON([
    "os": ProcessInfo.processInfo.operatingSystemVersionString,
    "responsibleForItself": ProcessInfo.processInfo.environment["V_PSTN_DISCLAIMED"] != nil,
    "permissions": permissions(),
    "processTapSupported": ProcessInfo.processInfo.isOperatingSystemAtLeast(OperatingSystemVersion(majorVersion: 14, minorVersion: 4, patchVersion: 0)),
    "defaultInput": readString(defIn, kAudioObjectPropertyName) ?? "?", "defaultOutput": readString(defOut, kAudioObjectPropertyName) ?? "?",
    "blackHole": bh.map { ["name": $0.name, "rate": $0.rate, "inputs": $0.inputs, "outputs": $0.outputs,
                          "outputLatencyMs": Double(deviceLatencyFrames($0.id, input: false)) * 1000 / $0.rate,
                          "inputLatencyMs": Double(deviceLatencyFrames($0.id, input: true)) * 1000 / $0.rate] as [String: Any] } ?? NSNull(),
  ])
case "request-permissions":
  // Run only while Tianyi is at the Air: macOS shows two prompts naming this
  // helper ("麦克风" and "系统录音"), and only a person may answer them.
  let sem = DispatchSemaphore(value: 0)
  AVCaptureDevice.requestAccess(for: .audio) { ok in emit(["type": "microphone", "granted": ok]); sem.signal() }
  sem.wait()
  let tap = Tap(targets: [], exclude: [], mute: false, rate: rate); tap.start()
  Thread.sleep(forTimeInterval: 2); tap.stop()
  printJSON(permissions())
case "devices":
  printJSON(devices().map { ["name": $0.name, "inputs": $0.inputs, "outputs": $0.outputs, "rate": $0.rate] as [String: Any] })
case "procs":
  printJSON(audioProcesses().map { ["pid": Int($0.pid), "name": $0.name, "bundle": $0.bundle, "runningInput": $0.input, "runningOutput": $0.output] as [String: Any] })
case "duplex", "tap", "play":
  // duplex = play (stdin -> device) + tap (call output -> stdout) in one process,
  // so a global tap can exclude exactly this process and never hears V itself.
  var player: Player?
  if command != "tap" {
    // --play-rate: stdin rate when it differs from the tap's (Voice sends 24 kHz, takes 16 kHz).
    player = Player(deviceName: arg("--play-device") ?? "BlackHole 2ch", rate: Double(arg("--play-rate") ?? "") ?? rate,
                    maxBufferMs: Int(arg("--play-buffer-ms") ?? "") ?? 2000, prefillMs: Int(arg("--prefill-ms") ?? "") ?? 0)
    player!.start()
    if let p = player { signal(SIGUSR1, SIG_IGN); let src = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main); src.setEventHandler { p.flush(); emit(["type": "play.flushed"]) }; src.resume(); _ = Unmanaged.passRetained(src) }
  }
  var tap: Tap?
  if command != "play" {
    let spec = arg("--tap") ?? "global"
    var exclude: [AudioObjectID] = []
    if spec == "global" { Thread.sleep(forTimeInterval: 0.2); if let me = processObject(pid: getpid()) { exclude.append(me) } else if player != nil { fail(6, "self-not-excludable") } }
    requirePermission("audioCapture")
    tap = Tap(targets: resolveTapTargets(spec), exclude: exclude, mute: flag("--mute"), rate: rate); tap!.start()
  }
  let done = DispatchSemaphore(value: 0)
  for s in [SIGINT, SIGTERM] { signal(s, SIG_IGN); let src = DispatchSource.makeSignalSource(signal: s, queue: .main); src.setEventHandler { done.signal() }; src.resume(); _ = Unmanaged.passRetained(src) }
  if let p = player { Thread.detachNewThread { p.pump(); if !flag("--keep-open") { done.signal() } } }
  DispatchQueue.global().async { done.wait(); tap?.stop(); player?.stop(); emit(["type": "stopped"]); exit(0) }
  dispatchMain()
case "record":
  requirePermission("microphone")
  let r = Recorder(deviceName: arg("--device") ?? "BlackHole 2ch", rate: rate); r.start()
  for s in [SIGINT, SIGTERM] { signal(s, SIG_DFL) }
  dispatchMain()
case "relay":
  requirePermission("microphone")
  let relay = Relay(input: arg("--in") ?? "BlackHole 2ch", output: arg("--out") ?? "MacBook Air扬声器", voiceProcessing: flag("--vpio"))
  _ = relay
  dispatchMain()
default:
  FileHandle.standardError.write("usage: pstn-mac-audio preflight|devices|procs|duplex|tap|play|record|relay [--rate 8000] [--play-rate R] [--play-buffer-ms N] [--prefill-ms N] [--play-device NAME] [--tap global|name:X,pid:N,bundle:B] [--mute]\n".data(using: .utf8)!)
  exit(2)
}
