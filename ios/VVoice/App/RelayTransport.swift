import Foundation
import VVoiceCore

/// URLSession can report a pending ping again when a successful socket closes.
/// Completion callbacks may run off the main actor; consume the continuation once.
final class RelayPingCompletion: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    init(_ continuation: CheckedContinuation<Void, Error>) { self.continuation = continuation }
    func finish(_ error: Error?) {
        let pending = lock.withLock { let value = continuation; continuation = nil; return value }
        if let error { pending?.resume(throwing: error) } else { pending?.resume() }
    }
}

@MainActor final class RelayTransport {
    private var socket: URLSessionWebSocketTask?
    private var receiver: Task<Void, Never>?
    private var sender: Task<Void, Never>?
    private var deadline: Task<Void, Never>?
    private var pinger: Task<Void, Never>?
    private var ready: CheckedContinuation<Void, Error>?
    private var closed = false
    private var queue: [(URLSessionWebSocketTask.Message, Int, Bool)] = []
    private var bufferedBytes = 0
    private var uploadedFrames = 0
    private var uploadedBytes = 0
    private var maxSendMS = 0.0
    private var maxBufferedBytes = 0
    /// Set from the call's runtime policy; the web page's rule when the service sends none.
    var upload = UploadBackpressure()
    var onEvent: (([String: Any]) throws -> Void)?
    var onFailure: ((Error) -> Void)?
    var onClose: (() -> Void)?
    private(set) var isConnected = false
    /// Bytes waiting to go up (audio and control); more than a fraction of a second of audio means the uplink is full.
    var queuedBytes: Int { bufferedBytes }
    /// The service hears the microphone more than 2 s late (`uplink.lag`, docs/terminal-media.md): the rest
    /// waits in this phone's own socket buffer, which `queuedBytes` cannot see. Send none until it drains.
    var uplinkBehind = false
    private(set) var lagShedFrames = 0
    var sentBytes: Int { uploadedBytes }
    private(set) var id: String?
    var onReservation: (([String: Any]) throws -> Void)?
    init(id: String? = nil) { self.id = id }
    func connect(session: URLSession, request: URLRequest) async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                ready = continuation
                let s = session.webSocketTask(with: request); socket = s; s.maximumMessageSize = 1_000_000; s.resume()
                receiver = Task { [weak self] in
                    do {
                        while !Task.isCancelled {
                            let message = try await s.receive()
                            guard let self, !self.closed else { return }
                            let data: Data
                            switch message { case .string(let text): data = Data(text.utf8); case .data(let bytes): data = bytes; @unknown default: throw VoiceError.protocolMismatch }
                            guard let v = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw VoiceError.protocolMismatch }
                            if self.id == nil {
                                if v["type"] as? String == "dial.error", let status = v["status"] as? Int {
                                    throw VoiceHTTPFailure.error(status: status) ?? VoiceError.protocolMismatch
                                }
                                guard v["type"] as? String == "reservation", v["dialVersion"] as? Int == 1,
                                      let id = v["voiceSessionId"] as? String, UUID(uuidString: id) != nil,
                                      v["transport"] as? String == "gateway-relay", let accept = self.onReservation else { throw VoiceError.protocolMismatch }
                                try accept(v); self.id = id; self.onReservation = nil
                                continue
                            }
                            guard v["type"] as? String != "reservation", v["voiceSessionId"] as? String == self.id else { throw VoiceError.protocolMismatch }
                            if v["type"] as? String == "ready" { self.isConnected = true; self.deadline?.cancel(); self.ready?.resume(); self.ready = nil }
                            if v["type"] as? String == "error" { throw VoiceError.unavailable }
                            try self.onEvent?(v)
                        }
                    } catch {
                        let status = (s.response as? HTTPURLResponse)?.statusCode ?? 101
                        self?.fail(status == 101 ? error : VoiceHTTPFailure.error(status: status) ?? error)
                    }
                }
                deadline = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(60)); guard !Task.isCancelled else { return }; self?.fail(VoiceError.connection)
                }
                pinger = Task { [weak self] in
                    while !Task.isCancelled {
                        do {
                            try await Task.sleep(for: .seconds(2))
                            let started = ProcessInfo.processInfo.systemUptime
                            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                                let completion = RelayPingCompletion(c)
                                s.sendPing { error in completion.finish(error) }
                            }
                            CallDiagnostics.record("relay.ping", code: "rttMS=\(Int((ProcessInfo.processInfo.systemUptime - started) * 1000))")
                        } catch { if !Task.isCancelled { self?.fail(error) }; return }
                    }
                }
            }
        } onCancel: { Task { @MainActor [weak self] in self?.close() } }
    }
    func sendAudio(_ data: Data) {
        guard admitAudio() else { return }
        enqueue(.data(data), bytes: data.count)
    }
    /// One Opus packet of the microphone, for a call whose service chose Opus input.
    func sendOpus(_ packet: Data) {
        guard admitAudio(), let data = try? JSONSerialization.data(withJSONObject: ["type": "input.opus", "audio": packet.base64EncodedString()]),
              let text = String(data: data, encoding: .utf8) else { return }
        // A JSON text frame, but microphone audio for the counters and the upload rule.
        enqueue(.string(text), bytes: data.count, audio: true)
    }
    private func admitAudio() -> Bool {
        guard !closed, socket != nil else { return false }
        if uplinkBehind { lagShedFrames += 1; return false }
        switch upload.decide(waiting: bufferedBytes, nowMS: ProcessInfo.processInfo.systemUptime * 1000) {
        case .send: return true
        case .resumed(let shedMS, let frames): CallDiagnostics.record("audio.upload-resumed", code: "shedMS=\(shedMS) frames=\(frames)"); return true
        case .shed(let first):
            if first { CallDiagnostics.record("audio.upload-shed", code: "queued=\(bufferedBytes)") }
            return false
        case .fail: CallDiagnostics.record("audio.upload-overflow"); fail(VoiceError.bufferOverflow); return false
        }
    }
    func send(_ value: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: value), let text = String(data: data, encoding: .utf8) else { return }
        enqueue(.string(text), bytes: data.count)
    }
    private func enqueue(_ message: URLSessionWebSocketTask.Message, bytes: Int, audio: Bool = false) {
        guard !closed, socket != nil else { return }
        // Audio is held back by `upload` above; this bounds what a control message may add on top.
        guard bufferedBytes + bytes <= upload.policy.shedBytes + 256_000 else { CallDiagnostics.record("audio.upload-overflow"); fail(VoiceError.bufferOverflow); return }
        queue.append((message, bytes, audio)); bufferedBytes += bytes
        maxBufferedBytes = max(maxBufferedBytes, bufferedBytes)
        guard sender == nil else { return }
        sender = Task { [weak self] in
            guard let self else { return }
            defer { self.sender = nil }
            do {
                while !self.closed, !self.queue.isEmpty {
                    let (m, count, isAudio) = self.queue.removeFirst()
                    let started = ProcessInfo.processInfo.systemUptime
                    try await self.socket?.send(m)
                    self.maxSendMS = max(self.maxSendMS, (ProcessInfo.processInfo.systemUptime - started) * 1000)
                    self.bufferedBytes = max(0, self.bufferedBytes - count)
                    if isAudio || { if case .data = m { return true }; return false }() {
                        self.uploadedFrames += 1; self.uploadedBytes += count
                        if self.uploadedFrames == 1 || self.uploadedFrames % 250 == 0 {
                            CallDiagnostics.record("audio.upload", code: "frames=\(self.uploadedFrames) bytes=\(self.uploadedBytes) queued=\(self.bufferedBytes) peak=\(self.maxBufferedBytes) sendMS=\(Int(self.maxSendMS))")
                        }
                    }
                }
            } catch { self.fail(error) }
        }
    }
    private func fail(_ error: Error) {
        guard !closed else { return }
        ready?.resume(throwing: error); ready = nil
        let cb = onFailure; close(); cb?(error)
    }
    func close() {
        guard !closed else { return }; closed = true; isConnected = false
        ready?.resume(throwing: CancellationError()); ready = nil
        deadline?.cancel(); pinger?.cancel(); receiver?.cancel(); sender?.cancel()
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        queue.removeAll(); bufferedBytes = 0
    }
}
