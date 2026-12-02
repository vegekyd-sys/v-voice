import Foundation
import Testing
@testable import VVoiceCore

private func fixture() throws -> [String: Any] {
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { root.deleteLastPathComponent() }
    return try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("Fixtures/native-runtime-v1.json"))) as! [String: Any]
}
private func mediaFrames() throws -> [[String: Any]] { try fixture()["mediaFrames"] as! [[String: Any]] }
/// The fixture's chunk is a 0.2 s chirp made by the service's own encoder (runtime-contract-fixture.mjs).
private func chirp(_ n: Int) -> [Int16] { (0..<n).map { i in let t = Double(i) / 24000; return Int16(9000 * sin(2 * .pi * (200 * t + 900 * t * t))) } }
private func correlation(_ a: [Int16], _ b: [Int16]) -> Double {
    var n = 0.0, x = 0.0, y = 0.0
    for i in 0..<min(a.count, b.count) { n += Double(a[i]) * Double(b[i]); x += Double(a[i]) * Double(a[i]); y += Double(b[i]) * Double(b[i]) }
    return n / (x * y).squareRoot()
}

@Test func serviceOpusChunkDecodesToTheSameSpeechAtTheSameSample() throws {
    let frame = try NativeRuntimeFrame.decode(try mediaFrames()[0], owner: "native-media-fixture", after: 0)
    let e = try #require(frame.effects.first)
    #expect(e.op == "audio.append" && e.codec == "opus24-v1" && e.audio == nil && e.samples == 4800)
    let pcm = try OpusChunkDecoder.decode(packets: e.packets!, samples: e.samples!)
    #expect(pcm.count == 9600)
    let decoded = pcm.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
    // The same samples libopus (the web page's decoder) returns for this chunk, to within rounding.
    let reference = try #require(Data(base64Encoded: try fixture()["mediaSpeech"] as! String)).withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
    #expect(reference.count == 4800)
    #expect(zip(decoded, reference).allSatisfy { abs(Int($0) - Int($1)) <= 2 })
    #expect(correlation(decoded, chirp(4800)) > 0.9)
}
@Test func uplinkLagEffectsAndMalformedOpusChunks() throws {
    let frames = try mediaFrames()
    let lag = try NativeRuntimeFrame.decode(frames[1], owner: "native-media-fixture", after: 1).effects[0]
    #expect(lag.op == "uplink.lag" && lag.behind == true && lag.lagMs == 2300)
    var bad = frames[0]; var effects = bad["effects"] as! [[String: Any]]
    effects[0]["packets"] = Array((effects[0]["packets"] as! [String]).dropLast())
    bad["effects"] = effects
    #expect(throws: (any Error).self) { try NativeRuntimeFrame.decode(bad, owner: "native-media-fixture", after: 0) }
    effects[0]["codec"] = "pcm-raw"
    bad["effects"] = effects
    #expect(throws: (any Error).self) { try NativeRuntimeFrame.decode(bad, owner: "native-media-fixture", after: 0) }
}
@Test func microphoneFramesBecomeOneOpusPacketEach() throws {
    let encoder = try #require(OpusMicEncoder())
    let samples = chirp(24_000)
    var packets: [Data] = []
    for f in 0..<50 {
        let frame = samples[f * 480 ..< f * 480 + 480].withUnsafeBufferPointer { Data(buffer: $0) }
        packets += encoder.encode(frame)
    }
    #expect(packets.count >= 48 && packets.count <= 50)
    let bytes = packets.reduce(0) { $0 + $1.count }
    // About 24 kbit/s instead of PCM's 384: one second of speech is a few kilobytes.
    #expect(bytes > 1500 && bytes < 6000)
    #expect(encoder.encode(Data(count: 10)).isEmpty)
}
@Test func reservationMediaIsTheServicesChoice() throws {
    #expect(try NativeMedia.decode(nil) == nil)
    let opus = try NativeMedia.decode(["version": 1, "input": "opus24-v1", "output": "opus24-v1", "markMS": 1000, "statsMS": 2000, "shed": true])
    #expect(opus == NativeMedia(opusInput: true, opusOutput: true, shed: true, markMS: 1000, statsMS: 2000))
    let pcm = try NativeMedia.decode(["version": 1, "input": "pcm16", "output": "pcm16", "markMS": 1000, "statsMS": 2000, "shed": false])
    #expect(pcm?.opusInput == false && pcm?.shed == false)
    #expect(throws: (any Error).self) { try NativeMedia.decode(["version": 2, "input": "pcm16", "output": "pcm16", "markMS": 1000, "statsMS": 2000]) }
    #expect(throws: (any Error).self) { try NativeMedia.decode(["version": 1, "input": "mp3", "output": "pcm16", "markMS": 1000, "statsMS": 2000]) }
}
