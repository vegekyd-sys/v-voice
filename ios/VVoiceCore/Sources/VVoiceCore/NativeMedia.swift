import AVFoundation

/// What the service chose for this call's audio (docs/terminal-media.md). The App only declares that it can
/// do version 1; which model gets Opus or uplink shedding is the service's decision, per call.
public struct NativeMedia: Sendable, Equatable {
    public let opusInput: Bool, opusOutput: Bool, shed: Bool
    public let markMS: Double, statsMS: Double
    public static let declaration = 1
    public static func decode(_ value: Any?) throws -> Self? {
        guard let value else { return nil }
        guard let v = value as? [String: Any], v["version"] as? Int == 1,
              let input = v["input"] as? String, let output = v["output"] as? String,
              ["opus24-v1", "pcm16"].contains(input), ["opus24-v1", "pcm16"].contains(output),
              let mark = (v["markMS"] as? NSNumber)?.doubleValue, let stats = (v["statsMS"] as? NSNumber)?.doubleValue,
              (250...10_000).contains(mark), (500...30_000).contains(stats) else { throw VoiceError.protocolMismatch }
        return .init(opusInput: input == "opus24-v1", opusOutput: output == "opus24-v1", shed: v["shed"] as? Bool == true, markMS: mark, statsMS: stats)
    }
}

private let opusPCM = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: true)!
private let opusFormat: AVAudioFormat = {
    var d = AudioStreamBasicDescription(mSampleRate: 24_000, mFormatID: kAudioFormatOpus, mFormatFlags: 0, mBytesPerPacket: 0, mFramesPerPacket: 480, mBytesPerFrame: 0, mChannelsPerFrame: 1, mBitsPerChannel: 0, mReserved: 0)
    return AVAudioFormat(streamDescription: &d)!
}()

/// 20 ms PCM16 microphone frames in, one 24 kbit/s Opus packet each out (the service's `createMicDecoder`).
public final class OpusMicEncoder {
    private let converter: AVAudioConverter
    private var pending: [AVAudioPCMBuffer] = []
    public init?() {
        guard let c = AVAudioConverter(from: opusPCM, to: opusFormat) else { return nil }
        c.bitRate = 24_000; converter = c
    }
    /// `frame`: 960 bytes of little-endian PCM16. Returns the packets ready now (normally one).
    public func encode(_ frame: Data) -> [Data] {
        guard frame.count == 960, let buffer = AVAudioPCMBuffer(pcmFormat: opusPCM, frameCapacity: 480) else { return [] }
        buffer.frameLength = 480
        frame.withUnsafeBytes { buffer.int16ChannelData![0].update(from: $0.bindMemory(to: Int16.self).baseAddress!, count: 480) }
        pending.append(buffer)
        var packets: [Data] = []
        while true {
            let out = AVAudioCompressedBuffer(format: opusFormat, packetCapacity: 4, maximumPacketSize: 1275)
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { [self] _, state in
                if pending.isEmpty { state.pointee = .noDataNow; return nil }
                state.pointee = .haveData; return pending.removeFirst()
            }
            guard status != .error, let descriptions = out.packetDescriptions else { pending.removeAll(); return packets }
            for i in 0..<Int(out.packetCount) {
                let d = descriptions[i]
                packets.append(Data(bytes: out.data.advanced(by: Int(d.mStartOffset)), count: Int(d.mDataByteSize)))
            }
            if out.packetCount == 0 { return packets }
        }
    }
}

/// One self-contained downlink chunk (`opus-downlink.mjs`): a fresh decoder state per chunk; libopus returns
/// one primer frame plus 156 samples of lookahead before the speech. AudioToolbox already leaves out the
/// first 60 of those, so speech starts at sample 576 here (checked against the service's own encoder).
public enum OpusChunkDecoder {
    public static let frame = 480, libopusSkip = 480 + 156, appleSkip = libopusSkip - 60
    public static func valid(packets: [String], samples: Int) -> Bool {
        samples >= frame && samples <= 240_000 && packets.count == (samples + libopusSkip + frame - 1) / frame
            && packets.allSatisfy { !$0.isEmpty && $0.utf8.count <= 1700 }
    }
    /// Little-endian PCM16, exactly `samples` long.
    public static func decode(packets encoded: [String], samples: Int) throws -> Data {
        guard valid(packets: encoded, samples: samples) else { throw VoiceError.protocolMismatch }
        let packets = try encoded.map { value -> Data in
            guard let d = Data(base64Encoded: value), !d.isEmpty, d.count <= 1275 else { throw VoiceError.protocolMismatch }
            return d
        }
        guard let converter = AVAudioConverter(from: opusFormat, to: opusPCM),
              let out = AVAudioPCMBuffer(pcmFormat: opusPCM, frameCapacity: AVAudioFrameCount(packets.count * frame)) else { throw VoiceError.audio }
        var next = 0, error: NSError?
        let status = converter.convert(to: out, error: &error) { _, state in
            guard next < packets.count else { state.pointee = .endOfStream; return nil }
            let packet = packets[next]; next += 1
            let buffer = AVAudioCompressedBuffer(format: opusFormat, packetCapacity: 1, maximumPacketSize: packet.count)
            packet.withUnsafeBytes { buffer.data.copyMemory(from: $0.baseAddress!, byteCount: packet.count) }
            buffer.packetDescriptions![0] = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(packet.count))
            buffer.packetCount = 1; buffer.byteLength = UInt32(packet.count)
            state.pointee = .haveData; return buffer
        }
        guard status != .error, let pcm = out.int16ChannelData?[0], Int(out.frameLength) >= appleSkip + samples else { throw VoiceError.audio }
        return Data(bytes: pcm.advanced(by: appleSkip), count: samples * 2)
    }
}
