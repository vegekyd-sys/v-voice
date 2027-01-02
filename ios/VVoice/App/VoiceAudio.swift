import AVFoundation
import OSLog
import SoundAnalysis
@preconcurrency import WebRTC
import VVoiceCore

/// One converter per input stream, invoked serially by the capture worker.
final class CaptureConverter: @unchecked Sendable {
    let converter: AVAudioConverter
    let target: AVAudioFormat
    let onFrame: @Sendable (Data, Double) -> Void
    private var accumulator = Data()
    init(input: AVAudioFormat, onFrame: @escaping @Sendable (Data, Double) -> Void) throws {
        target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: true)!
        guard let c = AVAudioConverter(from: input, to: target) else { throw VoiceError.audio }
        converter = c; self.onFrame = onFrame
    }
    func consume(_ input: AVAudioPCMBuffer) {
        let capacity = AVAudioFrameCount(Double(input.frameLength) * 24_000 / input.format.sampleRate + 32)
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        var supplied = false; var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, state in
            if supplied { state.pointee = .noDataNow; return nil }
            supplied = true; state.pointee = .haveData; return input
        }
        guard error == nil, status != .error, let samples = output.int16ChannelData?[0], output.frameLength > 0 else { return }
        accumulator.append(UnsafeBufferPointer(start: samples, count: Int(output.frameLength)))
        // Exactly 20 ms, signed little-endian PCM16 mono, matching the existing relay.
        while accumulator.count >= 960 {
            let frame = Data(accumulator.prefix(960)); accumulator.removeFirst(960)
            let energy = frame.withUnsafeBytes { bytes -> Double in
                let values = bytes.bindMemory(to: Int16.self)
                return sqrt(values.reduce(0) { $0 + pow(Double(Int16(littleEndian: $1)) / 32768, 2) } / 480)
            }
            onFrame(frame, energy)
        }
    }
}

private final class CaptureHandoff: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = 0
    private var reported = false
    func reserve() -> (accepted: Bool, report: Bool) {
        lock.lock(); defer { lock.unlock() }
        // UI scene transitions may briefly occupy the main actor. Keep at most
        // 1.28 s / 61 KB of 20 ms PCM here, still below the relay's 96 KB bound.
        // Normal delivery remains one frame at a time; sustained backlog fails.
        if pending < 64 { pending += 1; return (true, false) }
        let report = !reported; reported = true; return (false, report)
    }
    func release() { lock.lock(); pending = max(0, pending - 1); lock.unlock() }
}

@MainActor final class VoiceAudio {
    private let logger = Logger(subsystem: "com.versa.vvoice", category: "audio")
    private(set) var lastStartupFailure: String?
    private var generation = UUID()
    private var engine: AVAudioEngine?
    private var captureSink: VVCaptureSink?
    private var player: AVAudioPlayerNode?
    /// The sound of a video on the page (FilmSound.swift), beside the voice in the call's own engine.
    private var film: AVAudioPlayerNode?, filmEngine: AVAudioEngine?, filmFrom = 0.0, filmEnds = 0.0
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
    private var ledger = PlaybackLedger()
    private var outputEnvelope = PlaybackEnvelope()
    /// Display-only. The sample clock, not packet arrival, selects energy.
    var playbackRMS: Double? {
        guard startingOutput, ledger.queuedFrames > 0, let player, player.isPlaying,
              let rendered = player.lastRenderTime, let cursor = player.playerTime(forNodeTime: rendered) else { return nil }
        return outputEnvelope.rms(at: cursor.sampleTime)
    }
    private var lastCaptureAt = Date.distantPast
    private var capturedInput = false
    private var captureFrames = 0
    private var captureActiveFrames = 0
    private var capturePeak = 0.0
    private var captureMaxGapMS = 0.0
    private var captureMaxDeliveryMS = 0.0
    private var previousCaptureTime: Double?
    private var outputFirstAt: Double?
    /// Every frame accepted for playback this call (with `queuedFrames`, how far the voice has got).
    private(set) var outputFrames = 0
    private var outputStartedOnce = false
    private var started = false
    private var outputFinished = false
    private var startingOutput = false
    private(set) var playbackPaused = false
    /// The service's rule while the caller speaks over V (`speechYield`): soften V to a quarter
    /// (about −12 dB, as the web page does) instead of pausing. Set per call.
    var ducksForSpeech = false
    private(set) var playbackDucked = false
    /// V is giving way to the caller: paused, or softened under `ducksForSpeech`.
    var yieldedToSpeech: Bool { playbackPaused || playbackDucked }
    static let duckGain: Float = 0.25
    private var ownsSessionActivation = false
    var onInput: ((Data, Double) -> Void)?
    var onPlayback: ((Bool) -> Void)?
    var onDrained: (() -> Void)?
    var onFailure: ((Error) -> Void)?
    private var rtcActive = false
    var isRunning: Bool { rtcActive || engine?.isRunning == true }
    /// Both transports must be mixable *before* activation, including after an
    /// interruption. Never ask the session to pause or continuously duck media.
    static func callOptions(outputs: [AVAudioSession.Port]) -> AVAudioSession.CategoryOptions {
        var options: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetoothHFP]
        if outputs.allSatisfy({ $0 == .builtInSpeaker || $0 == .builtInReceiver }) {
            options.insert(.defaultToSpeaker)
        }
        return options
    }
    private static var sessionOptions: AVAudioSession.CategoryOptions {
        callOptions(outputs: AVAudioSession.sharedInstance().currentRoute.outputs.map(\.portType))
    }

    /// Mutually exclusive native backend. WebRTC owns its Voice Processing I/O;
    /// the call's VoiceAudio still owns session activation and teardown.
    func startWebRTC() throws {
        stop()
        let session = RTCAudioSession.sharedInstance()
        session.useManualAudio = true
        session.lockForConfiguration(); defer { session.unlockForConfiguration() }
        let config = RTCAudioSessionConfiguration()
        config.category = AVAudioSession.Category.playAndRecord.rawValue
        config.categoryOptions = Self.sessionOptions
        config.mode = AVAudioSession.Mode.voiceChat.rawValue
        // The WebRTC audio device reapplies its own configuration when I/O starts.
        RTCAudioSessionConfiguration.setWebRTC(config)
        do { try session.setConfiguration(config, active: true) }
        catch { throw VoiceError.audio }
        rtcActive = true; session.isAudioEnabled = true
    }
    var observation: PlaybackObservation?
    func observePlayback() -> [String:Any]? {
        let played = playbackSampleTime
        let moving = startingOutput && !playbackPaused && player?.isPlaying == true
        let queued = ledger.queuedFrames
        return observation?.read(queued:queued,position:played,playing:moving)
    }
    var queuedFrames: Int { ledger.queuedFrames }
    /// Hardware render position, used to verify continuity without recording audio.
    var playbackSampleTime: Int64? {
        guard let player, player.isPlaying, let rendered = player.lastRenderTime else { return nil }
        return player.playerTime(forNodeTime: rendered)?.sampleTime
    }

    static func configureSession() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: sessionOptions)
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.02)
    }
    func start() throws {
        stop()
        lastStartupFailure = nil
        let session = AVAudioSession.sharedInstance()
        var stage = "category"
        do {
            try Self.configureSession()
            stage = "activation"
            try session.setActive(true); ownsSessionActivation = true
            let e = AVAudioEngine(); let p = AVAudioPlayerNode(); e.attach(p)
            // Configure both I/O nodes while stopped. Voice Processing I/O requires
            // matching input/output stream formats (unlike the simulator's HAL).
            let input = e.inputNode
            let output = e.outputNode
            #if !targetEnvironment(simulator)
            // Simulator HAL is not the device Voice Processing I/O unit.
            stage = "voice-processing"
            try input.setVoiceProcessingEnabled(true)
            // Keep echo cancellation. Let iOS soften music lightly during speech
            // and bring it back in the gaps, without changing system volume.
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: true, duckingLevel: .min)
            #endif
            stage = "input-format"
            let inputFormat = input.outputFormat(forBus: 0)
            guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else { throw VoiceError.audio }
            e.connect(p, to: e.mainMixerNode, format: format)
            let f = AVAudioPlayerNode(); e.attach(f); e.connect(f, to: e.mainMixerNode, format: FilmSound.format)
            // Keep the 24 kHz network/player format upstream of the mixer; the
            // duplex I/O stream must use the microphone's negotiated format.
            e.connect(e.mainMixerNode, to: output, format: inputFormat)
            let captureOwner = generation
            let handoff = CaptureHandoff()
            let converter = try CaptureConverter(input: inputFormat) { [weak self] data, rms in
                let capturedAt = ProcessInfo.processInfo.systemUptime
                let slot = handoff.reserve()
                guard slot.accepted else {
                    if slot.report { Task { @MainActor [weak self] in
                        guard let self, self.generation == captureOwner else { return }; CallDiagnostics.record("audio.capture-overflow"); self.onFailure?(VoiceError.bufferOverflow)
                    } }
                    return
                }
                Task { @MainActor [weak self] in
                    handoff.release()
                    guard let self, self.started, self.generation == captureOwner else { return }
                    self.capturedInput = true; self.lastCaptureAt = Date()
                    let deliveredAt = ProcessInfo.processInfo.systemUptime
                    if let previous = self.previousCaptureTime { self.captureMaxGapMS = max(self.captureMaxGapMS, (capturedAt - previous) * 1000) }
                    self.previousCaptureTime = capturedAt
                    self.captureMaxDeliveryMS = max(self.captureMaxDeliveryMS, (deliveredAt - capturedAt) * 1000)
                    self.captureFrames += 1
                    if rms >= 0.002 { self.captureActiveFrames += 1 }
                    self.capturePeak = max(self.capturePeak, rms)
                    if self.captureFrames == 1 || self.captureFrames % 250 == 0 { self.recordCapture() }
                    self.onInput?(data, rms)
                }
            }
            guard let sink = VVCaptureSink(format: inputFormat, handler: { @Sendable buffer in converter.consume(buffer) }, overflow: { @Sendable [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.generation == captureOwner else { return }
                    CallDiagnostics.record("audio.capture-overflow"); self.onFailure?(VoiceError.bufferOverflow)
                }
            }) else { throw VoiceError.audio }
            e.attach(sink.node); e.connect(input, to: sink.node, format: inputFormat)
            captureSink = sink
            engine = e; player = p; film = f; stage = "engine-start"; e.prepare(); try e.start(); started = true
            CallDiagnostics.record("audio.hardware", code: "rate=\(Int(session.sampleRate)) ioMS=\(Int(session.ioBufferDuration * 1000)) inMS=\(Int(session.inputLatency * 1000)) outMS=\(Int(session.outputLatency * 1000))")
        } catch {
            let failure = "\(stage): \((error as NSError).domain) (\((error as NSError).code))"
            lastStartupFailure = failure
            logger.error("Audio startup failed: \(failure, privacy: .public)")
            CallDiagnostics.record("audio.start-failed", code: failure)
            stop(); throw VoiceError.audio
        }
    }
    func waitUntilCapturing() async throws {
        for _ in 0..<50 {
            guard isRunning else {
                lastStartupFailure = "engine stopped before first PCM frame (captured=\(capturedInput))"
                logger.error("Audio engine stopped before first PCM frame")
                throw VoiceError.audio
            }
            if capturedInput, Date().timeIntervalSince(lastCaptureAt) < 0.3 { return }
            try await Task.sleep(for: .milliseconds(30))
        }
        CallDiagnostics.record("audio.capture-timeout")
        throw VoiceError.audio
    }
    func play(_ data: Data, sequence: Int?) throws {
        guard started, isRunning, let player else { throw VoiceError.audio }
        guard !data.isEmpty, data.count % 2 == 0, data.count <= 480_000 else { throw VoiceError.protocolMismatch }
        let count = data.count / 2
        guard try ledger.accept(frames: count, sequence: sequence) else { return }
        outputFrames += count
        if outputFirstAt == nil {
            outputFirstAt = ProcessInfo.processInfo.systemUptime
            CallDiagnostics.record("audio.output-first", code: "ms=\(count / 24) paused=\(playbackPaused)")
        }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)), let dst = buffer.floatChannelData?[0] else { throw VoiceError.audio }
        data.withUnsafeBytes { bytes in
            let samples = bytes.bindMemory(to: Int16.self)
            for i in 0..<count { dst[i] = Float(Int16(littleEndian: samples[i])) / 32768 }
        }
        outputEnvelope.appendPCM16(data)
        observation?.append(data)
        outputFinished = false; buffer.frameLength = AVAudioFrameCount(count)
        let epoch = ledger.epoch
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.ledger.epoch == epoch else { return }
                if self.ledger.consumed(count, epoch: epoch) {
                    self.startingOutput = false
                    self.player?.pause()
                    self.onPlayback?(false)
                    if self.outputFinished { self.onDrained?() }
                }
            }
        }
        if ledger.queuedFrames >= 2880 { startPlayback() }
    }
    private func startPlayback() {
        guard !playbackPaused, !startingOutput, ledger.queuedFrames > 0 else { return }
        startingOutput = true; player?.play(); onPlayback?(true)
        if !outputStartedOnce {
            outputStartedOnce = true
            CallDiagnostics.record("audio.output-start", code: "waitMS=\(Int((ProcessInfo.processInfo.systemUptime - (outputFirstAt ?? ProcessInfo.processInfo.systemUptime)) * 1000)) queuedMS=\(ledger.queuedFrames / 24)")
        }
    }
    /// The caller is speaking over V: pause, or soften V when the call's rule says so.
    func yieldToSpeech(_ held: Bool) {
        guard ducksForSpeech else { setPlaybackPaused(held); return }
        guard playbackDucked != held else { return }; playbackDucked = held
        CallDiagnostics.record(held ? "audio.output-duck" : "audio.output-unduck", code: "queuedMS=\(ledger.queuedFrames / 24)")
        player?.volume = held ? Self.duckGain : 1
    }
    /// Pause the render cursor without removing scheduled buffers or stopping capture.
    func setPlaybackPaused(_ paused: Bool) {
        guard playbackPaused != paused else { return }; playbackPaused = paused
        CallDiagnostics.record(paused ? "audio.output-pause" : "audio.output-resume", code: "queuedMS=\(ledger.queuedFrames / 24)")
        if paused { player?.pause(); onPlayback?(false) }
        else if startingOutput, ledger.queuedFrames > 0 { player?.play(); onPlayback?(true) }
        else if ledger.queuedFrames >= 2880 || outputFinished { startPlayback() }
    }
    /// A finite, quiet connection cue after upstream and actual microphone I/O are ready.
    /// Capture remains live; this never substitutes for background execution.
    func playReadyCue() {
        guard isRunning, let player, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3360), let dst = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = 3360
        for i in 0..<3360 {
            let t = Double(i) / 24_000
            let envelope = pow(sin(Double.pi * Double(i) / 3360), 2) * 0.07
            dst[i] = Float((sin(2 * Double.pi * 660 * t) + sin(2 * Double.pi * 880 * t)) * envelope)
        }
        outputEnvelope.skip(frames: 3360)
        observation?.skipCue(3360)
        let epoch = ledger.epoch
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.ledger.epoch == epoch, self.ledger.queuedFrames == 0 else { return }; self.player?.pause()
            }
        }
        player.play()
    }
    func markOutputDone() {
        CallDiagnostics.record("audio.output-done", code: "queuedMS=\(ledger.queuedFrames / 24) paused=\(playbackPaused)")
        outputFinished = true
        observation?.finish()
        if ledger.queuedFrames > 0 { startPlayback() } else { onDrained?() }
    }
    func clear() {
        outputFirstAt = nil; outputStartedOnce = false
        outputEnvelope.reset()
        observation?.clear()
        ledger.clear(); playbackPaused = false; player?.stop(); startingOutput = false; outputFinished = false; onPlayback?(false)
        if playbackDucked { playbackDucked = false; player?.volume = 1 }
    }
    func beginStream() {
        clear(); ledger.beginStream()
    }
    func stop() {
        if rtcActive {
            rtcActive = false
            let session = RTCAudioSession.sharedInstance(); session.isAudioEnabled = false
            session.lockForConfiguration(); try? session.setActive(false); session.unlockForConfiguration()
        }
        if capturedInput { recordCapture() }
        generation = UUID(); started = false; capturedInput = false; lastCaptureAt = .distantPast; clear()
        captureFrames = 0; captureActiveFrames = 0; capturePeak = 0
        captureMaxGapMS = 0; captureMaxDeliveryMS = 0; previousCaptureTime = nil
        engine?.stop(); captureSink?.invalidate(); engine = nil; captureSink = nil; player = nil
        stopFilm(); film = nil; filmEngine?.stop(); filmEngine = nil
        if ownsSessionActivation {
            ownsSessionActivation = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
    /// Plays a video's sound from a point of it. Nothing of the call is touched: the microphone goes on and
    /// V's voice is mixed with it, as a web page does.
    func playFilm(_ file: AVAudioFile, at seconds: Double) throws {
        guard isRunning else { throw VoiceError.audio }
        // A WebRTC call's engine belongs to WebRTC; the film has a player of its own in the same session.
        if film == nil {
            let e = AVAudioEngine(), f = AVAudioPlayerNode(); e.attach(f); e.connect(f, to: e.mainMixerNode, format: FilmSound.format)
            e.prepare(); try e.start(); filmEngine = e; film = f
        }
        if let filmEngine, !filmEngine.isRunning { try filmEngine.start() }
        guard let film, file.processingFormat == FilmSound.format else { throw VoiceError.audio }
        film.stop()
        let session = AVAudioSession.sharedInstance(), rate = FilmSound.format.sampleRate
        // (What is scheduled now is heard one buffer and the output's latency later, and the picture is ahead by that much.)
        let from = max(0, seconds) + session.outputLatency + session.ioBufferDuration
        let start = AVAudioFramePosition(from * rate)
        filmFrom = from; filmEnds = Double(file.length) / rate
        guard start < file.length else { return }
        film.scheduleSegment(file, startingFrame: start, frameCount: AVAudioFrameCount(file.length - start), at: nil, completionHandler: nil)
        film.play()
    }
    func stopFilm() { film?.stop() }
    /// Where the film's sound is, as heard; nil when none is playing.
    var filmPosition: Double? {
        guard let film, film.isPlaying, let rendered = film.lastRenderTime, let cursor = film.playerTime(forNodeTime: rendered) else { return nil }
        let session = AVAudioSession.sharedInstance()
        let at = filmFrom + Double(cursor.sampleTime) / cursor.sampleRate
        return at < filmEnds ? at - session.outputLatency - session.ioBufferDuration : nil
    }
    /// Only aggregate signal levels and system flags; never samples or device names.
    private func recordCapture() {
        let session = AVAudioSession.sharedInstance()
        let route = session.currentRoute.inputs.first?.portType.rawValue ?? "none"
        let systemMuted = AVAudioApplication.shared.isInputMuted
        let processingMuted = engine?.inputNode.isVoiceProcessingInputMuted ?? false
        CallDiagnostics.record("audio.capture", code: "frames=\(captureFrames) active=\(captureActiveFrames) peakMilli=\(Int(capturePeak * 1000)) appMuted=\(systemMuted) vpMuted=\(processingMuted) route=\(route)")
        CallDiagnostics.record("audio.capture-timing", code: "frames=\(captureFrames) gapMS=\(Int(captureMaxGapMS)) mainMS=\(Int(captureMaxDeliveryMS))")
    }
}

/// On-device acoustic classification of post-AEC PCM. No transcription, storage
/// or network request; stale/overloaded analysis simply leaves service onset in charge.
final class VoiceSpeechClassifier: NSObject, SNResultsObserving, @unchecked Sendable {
    private let worker = DispatchQueue(label: "com.versa.vvoice.speech-classifier", qos: .userInitiated)
    private let lock = NSLock()
    private var pending = 0, stopped = false
    private var position: Int64 = 0
    private var analyzer: SNAudioStreamAnalyzer?
    private var latestEnd: Int64 = 0, latestAt = 0.0
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!
    private let result: @Sendable (Double, Double) -> Void
    init(result: @escaping @Sendable (Double, Double) -> Void) {
        self.result = result; super.init()
        worker.async { [self] in
            do {
                let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
                request.windowDuration = CMTime(seconds: 0.5, preferredTimescale: 24000)
                request.overlapFactor = 0.5
                let analyzer = SNAudioStreamAnalyzer(format: format)
                try analyzer.add(request, withObserver: self); self.analyzer = analyzer
            } catch { result(0, 0) }
        }
    }
    func submit(_ pcm: Data, at: Double) {
        let count = pcm.count / 2
        let start: Int64? = lock.withLock {
            let start = position; position += Int64(count)
            guard !stopped, pending < 6 else { return nil }
            pending += 1; return start
        }
        guard let start else { return }
        worker.async { [self] in
            defer { lock.withLock { pending -= 1 } }
            guard !lock.withLock({ stopped }), let analyzer,
                  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)) else { return }
            buffer.frameLength = AVAudioFrameCount(count)
            pcm.withUnsafeBytes { bytes in
                let samples = bytes.bindMemory(to: Int16.self)
                for i in 0..<count { buffer.floatChannelData![0][i] = Float(Int16(littleEndian: samples[i])) / 32768 }
            }
            lock.withLock { latestEnd = start + Int64(count); latestAt = at }
            analyzer.analyze(buffer, atAudioFramePosition: start)
        }
    }
    func stop() {
        lock.withLock { stopped = true }
        worker.async { [self] in analyzer?.removeAllRequests(); analyzer = nil }
    }
    func request(_ request: any SNRequest, didProduce result: any SNResult) {
        guard let classification = result as? SNClassificationResult else { return }
        let end = CMTimeGetSeconds(CMTimeRangeGetEnd(classification.timeRange)) * 24000
        let at = lock.withLock { stopped ? 0 : latestAt - (Double(latestEnd) - end) / 24 }
        self.result(classification.classification(forIdentifier: "speech")?.confidence ?? 0, at)
    }
    func request(_ request: any SNRequest, didFailWithError error: any Error) { result(0, 0) }
    func requestDidComplete(_ request: any SNRequest) {}
}

/// Temporary, output-only observation of accepted 24 kHz playback. No capture
/// samples, files, polling tasks, or additional audio sessions. A slow visible
/// surface may drop visual frames, but must never block or replay the player.
struct PlaybackObservation {
    private(set) var epoch = 0
    private var written = 0
    private var pending = Data()
    private var pendingAt = 0
    private var tail = false
    private var consumed = 0
    private var cueFrames = 0
    private static let capacity = 48_000
    mutating func clear() {
        epoch += 1; written=0; pending=Data(); pendingAt=0; consumed=0; cueFrames=0; tail=false
    }
    mutating func skipCue(_ count: Int) { cueFrames += count }
    mutating func append(_ frames: Data) {
        guard frames.count.isMultiple(of: 2) else { return }
        written += frames.count/2
        if frames.count >= Self.capacity {
            pending=Data(frames.suffix(Self.capacity))
        } else {
            let extra=pending.count+frames.count-Self.capacity
            if extra>0 { pending.removeFirst(extra) }
            pending.append(frames)
        }
        pendingAt=written-pending.count/2
        tail=false
    }
    mutating func finish() { tail=true }
    mutating func read(queued: Int, position: Int64?, playing: Bool) -> [String:Any] {
        let hardware = position.map { max(0, Int($0)-cueFrames) } ?? 0
        consumed = min(written, max(consumed, written-queued, hardware))
        var reply: [String:Any] = ["epoch":epoch,"offset":pendingAt,"played":consumed,
                                   "playing":playing && consumed<written, "tail":tail]
        if !pending.isEmpty { reply["pcm"]=pending.base64EncodedString();pending=Data();pendingAt=written }
        tail=false
        return reply
    }
}
