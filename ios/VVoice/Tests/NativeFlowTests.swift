import XCTest
import Foundation
import AVFoundation
import ActivityKit
import SwiftUI
import VVoiceCore
@testable import VVoice
#if PRIVATE_PHONE && targetEnvironment(simulator)
@testable import class PhoneEngine.PhoneStandby
#endif

@MainActor final class NativeFlowTests: XCTestCase {
    private let base = VoiceFixture.base
    private func fixture(_ command: String, _ values: [String: Any] = [:]) async throws {
        var r = URLRequest(url: base.appendingPathComponent("fixture/command")); r.httpMethod = "POST"
        r.httpBody = try JSONSerialization.data(withJSONObject: values.merging(["command":command]) { _, new in new }); r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await URLSession.shared.data(for: r)
    }
    private func stats() async throws -> [String: Any] {
        let (d, _) = try await URLSession.shared.data(from: base.appendingPathComponent("fixture/state"))
        return try JSONSerialization.jsonObject(with: d) as! [String: Any]
    }
    private func client(audio: VoiceAudio = VoiceAudio(), store suppliedStore: BindingStore? = nil) async throws -> CallCoordinator {
        try await fixture("reset")
        let store = suppliedStore ?? BindingStore(service: "com.versa.vvoice.tests.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: "v_voice_access=fixture-cookie"))
        let call = CallCoordinator(api: VoiceAPI(store: store), audio: audio); call.sceneChanged(.active)
        // Finish foreground status discovery before a test changes fixture capabilities.
        try await until { !call.modelOptions.isEmpty }
        let stateURL = base.appendingPathComponent("fixture/state")
        addTeardownBlock { @MainActor in
            await call.end()
            let deadline = Date().addingTimeInterval(10)
            var retired = false
            while Date() < deadline {
                let (data, _) = try await URLSession.shared.data(from: stateURL)
                let snapshot = try JSONSerialization.jsonObject(with: data) as! [String: Any]
                if snapshot["active"] is NSNull { retired = true; break }
                try await Task.sleep(for: .milliseconds(50))
            }
            XCTAssertTrue(retired, "Background cleanup must finish before resetting the fixture")
            call.forget()
        }
        return call
    }
    private func until(_ predicate: @MainActor () async throws -> Bool, timeout: Double = 10, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if try await predicate() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("Timed out waiting for native client state", file: file, line: line)
    }
    private var lifecycleFile: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("VVoiceCallLifecycle.json")
    }
    private func documentAlerts() -> Int {
        let rows = (try? Data(contentsOf: lifecycleFile)).flatMap { try? JSONDecoder().decode([[String: String]].self, from: $0) } ?? []
        return rows.filter { $0["event"] == "island.attention.requested" && $0["code"] == "document" }.count
    }
    #if PRIVATE_PHONE && targetEnvironment(simulator)
    func testPrivateStandbyHandsOffToNativeAudioAndReturnsAfterHangup() async throws {
        let standby = PhoneStandby.shared
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await fixture("fast-mode"); try await fixture("native-mode"); try await fixture("runtime-mode")
        await call.refreshOptions()
        call.model = .seeduplex
        let session = AVAudioSession.sharedInstance()
        defer { standby.setRequested(false) }
        standby.setRequested(true)
        XCTAssertTrue(standby.isPlaying)
        XCTAssertEqual(session.category, .playback)
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers))
        try await call.startOrContinue()
        XCTAssertTrue(standby.call)
        XCTAssertFalse(standby.isPlaying)
        XCTAssertEqual(session.category, .playAndRecord)
        try await until { (try await self.stats())["inputFrames"] as? Int ?? 0 > 3 }
        // The next idle check must not take the microphone from Voice.
        standby.check()
        XCTAssertTrue(audio.isRunning)
        XCTAssertEqual(session.category, .playAndRecord)
        await call.end()
        XCTAssertFalse(audio.isRunning)
        XCTAssertFalse(standby.call)
        XCTAssertTrue(standby.isPlaying)
        XCTAssertEqual(session.category, .playback)
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers))
        // If the owner stops the receiver during a call, hangup must not restore it.
        try await call.startOrContinue()
        standby.setRequested(false)
        XCTAssertTrue(audio.isRunning)
        XCTAssertEqual(session.category, .playAndRecord)
        await call.end()
        XCTAssertFalse(standby.isPlaying)
        XCTAssertEqual(standby.state, .off)
    }

    func testPrivateStandbyRecoversAfterManualAndNaturalSampleEnd() async throws {
        let standby = PhoneStandby.shared
        let call = try await client()
        let sample = ComparisonPlayback()
        let session = AVAudioSession.sharedInstance()
        defer {
            standby.setRequested(false)
            sample.stop(callActive: call.active)
        }
        standby.setRequested(true)
        XCTAssertTrue(standby.isPlaying)
        await sample.play("sample-a", call: call)
        XCTAssertEqual(sample.playing, "sample-a")
        XCTAssertFalse(standby.isPlaying)
        sample.stop(callActive: false)
        XCTAssertTrue(standby.isPlaying)
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers))

        await sample.play("sample-a", call: call)
        XCTAssertEqual(sample.playing, "sample-a")
        XCTAssertFalse(standby.isPlaying)
        try await until { sample.playing == nil && standby.isPlaying }
        // Dismissing the view after the delegate callback must not deactivate standby.
        sample.stop(callActive: false)
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertTrue(standby.isPlaying)
        XCTAssertEqual(session.category, .playback)
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers))
    }

    func testPrivateStandbyYieldsWhenAlreadyInCallAndHonorsStopDuringInterruption() {
        let standby = PhoneStandby.shared
        defer {
            standby.setRequested(false)
            standby.setPreview(false)
            standby.setCall(false)
        }
        standby.setCall(true)
        standby.setRequested(true)
        XCTAssertEqual(standby.state, .waitingForAudio)
        standby.setPreview(true)
        standby.setCall(false)
        XCTAssertFalse(standby.isPlaying)
        standby.setPreview(false)
        XCTAssertTrue(standby.isPlaying)
        let note: (AVAudioSession.InterruptionType) -> Void = { kind in
            NotificationCenter.default.post(name: AVAudioSession.interruptionNotification,
                object: AVAudioSession.sharedInstance(), userInfo: [AVAudioSessionInterruptionTypeKey: kind.rawValue])
        }
        note(.began)
        XCTAssertFalse(standby.isPlaying)
        note(.ended)
        XCTAssertTrue(standby.isPlaying)
        note(.began)
        standby.setRequested(false)
        note(.ended)
        standby.foreground()
        XCTAssertFalse(standby.isPlaying)
        XCTAssertEqual(standby.state, .off)
    }
    #endif

    func testFastDialUsesOneConnectionAndKeepsCaptureMuteEndAndRedial() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await fixture("fast-mode"); try await fixture("native-mode"); try await fixture("runtime-mode")
        await call.refreshOptions(); call.model = .seeduplex
        let before = try await stats()
        try await call.startOrContinue()
        XCTAssertTrue(call.active); XCTAssertTrue(audio.isRunning)
        try await until { (try await self.stats())["inputFrames"] as? Int ?? 0 > 3 }
        let first = try await stats()
        XCTAssertEqual(first["fastDials"] as? Int, 1)
        XCTAssertEqual(first["statusRequests"] as? Int, before["statusRequests"] as? Int)
        XCTAssertEqual(first["sessionRequests"] as? Int, 0)
        call.toggleMute(); XCTAssertTrue(call.muted); call.toggleMute()
        await call.end(); XCTAssertFalse(audio.isRunning)
        try await call.startOrContinue(); XCTAssertTrue(call.active)
        let second = try await stats(); XCTAssertEqual(second["fastDials"] as? Int, 2)
        XCTAssertEqual(second["sessionRequests"] as? Int, 0)
    }
    func testAppMediaSendsOpusMarksAndStatsAndWaitsWhileTheUplinkIsBehind() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await fixture("fast-mode"); try await fixture("runtime-mode"); try await fixture("media-mode")
        await call.refreshOptions(); call.model = .seeduplex
        try await call.startOrContinue()
        let dial = try await stats()
        XCTAssertEqual((dial["lastSessionRequest"] as? [String: Any])?["nativeMediaVersion"] as? String, "1")
        // The microphone goes up as Opus packets, not binary PCM, and the greeting arrives as Opus and plays.
        try await until { (try await self.stats())["opusPackets"] as? Int ?? 0 > 10 }
        try await until { (try await self.stats())["playbackStarts"] as? Int ?? 0 > 0 }
        let afterGreeting = try await stats(); XCTAssertEqual(afterGreeting["inputFrames"] as? Int, 0)
        try await until({ let s = try await self.stats(); return s["uplinkMarks"] as? Int ?? 0 >= 2 && s["mediaStats"] as? Int ?? 0 >= 1 }, timeout: 8)
        let reported = try await stats(); let report = try XCTUnwrap(reported["lastPlaybackStats"] as? [String: Any])
        XCTAssertGreaterThan(report["inputOpusPackets"] as? Int ?? 0, 0); XCTAssertGreaterThan(report["outputBytes"] as? Int ?? 0, 0)
        // Told the uplink is behind, the App sends no microphone audio until it is told it caught up.
        try await fixture("uplink-lag", ["behind": true, "lagMs": 2400])
        try await Task.sleep(for: .milliseconds(300))
        let heldStats = try await stats(); let held = heldStats["opusPackets"] as? Int ?? 0
        try await Task.sleep(for: .milliseconds(1000))
        let whileBehind = try await stats(); XCTAssertLessThanOrEqual(whileBehind["opusPackets"] as? Int ?? 0, held + 1)
        try await fixture("uplink-lag", ["behind": false, "lagMs": 300])
        try await until { (try await self.stats())["opusPackets"] as? Int ?? 0 > held + 10 }
        XCTAssertTrue(call.active)
    }
    func testAnOlderServiceNeverSeesTheMediaDeclaration() async throws {
        let call = try await client()
        try await fixture("fast-mode"); try await fixture("runtime-mode")
        await call.refreshOptions(); call.model = .seeduplex
        try await call.startOrContinue()
        try await until { (try await self.stats())["inputFrames"] as? Int ?? 0 > 3 }
        let s = try await stats()
        XCTAssertNil((s["lastSessionRequest"] as? [String: Any])?["nativeMediaVersion"])
        XCTAssertEqual(s["opusPackets"] as? Int, 0); XCTAssertEqual(s["uplinkMarks"] as? Int, 0)
    }
    func testFastDialCancellationBeforeReservationDoesNotResurrectOrRedial() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio); try await fixture("fast-mode"); await call.refreshOptions(); call.model = .seeduplex
        try await fixture("slow-session", ["ms": 500])
        let attempt = Task { try await call.startOrContinue() }
        try await until { (try await self.stats())["fastDials"] as? Int == 1 }
        await call.end(); _ = try? await attempt.value
        try await until { (try await self.stats())["active"] is NSNull }
        XCTAssertFalse(call.active); XCTAssertFalse(audio.isRunning)
        let result = try await stats(); XCTAssertEqual(result["fastDials"] as? Int, 1); XCTAssertEqual(result["sessionRequests"] as? Int, 0)
    }
    func testFastDialRejectsWrongOwnerWithoutAutomaticSecondCall() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio); try await fixture("fast-mode"); try await fixture("fast-wrong-owner"); await call.refreshOptions(); call.model = .seeduplex
        do { try await call.startOrContinue(); XCTFail("Foreign ready must fail") }
        catch { XCTAssertEqual(error as? VoiceError, .protocolMismatch) }
        XCTAssertFalse(call.active); XCTAssertFalse(audio.isRunning)
        let result = try await stats(); XCTAssertEqual(result["fastDials"] as? Int, 1); XCTAssertEqual(result["sessionRequests"] as? Int, 0)
    }
    func testFastDialExplicitUnsupportedEndpointFallsBackToLegacy() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio); try await fixture("fast-mode"); await call.refreshOptions(); try await fixture("fast-reject"); call.model = .seeduplex
        try await call.startOrContinue(); XCTAssertTrue(call.active)
        let result = try await stats(); XCTAssertEqual(result["sessions"] as? Int, 1); XCTAssertEqual(result["sessionRequests"] as? Int, 1)
    }
    func testBothIslandLayoutsFollowPlaybackAndKeepReportEntry() async throws {
        let call = try await client()
        try await call.startOrContinue()
        try await until { call.conversation.turns.contains { $0.text.contains("本地音频测试") } && call.phase == .listening }
        call.selectIslandLayout(.conversation, callID: call.presentationID)
        try await fixture("wave-demo")
        let activity = try XCTUnwrap(Activity<CallAttributes>.activities.first)
        try await until { activity.content.state.island.audioSource == .output }
        let first = activity.content.state.island.levels
        try await until { activity.content.state.island.levels != first && activity.content.state.island.audioSource == .output }
        XCTAssertTrue(IslandCallSurface(state: activity.content.state, callID: call.presentationID).showsWaveform)
        try await fixture("report")
        try await until { activity.content.state.documentID == "fixture-plan" }
        let surface = IslandCallSurface(state: activity.content.state, callID: call.presentationID)
        XCTAssertTrue(surface.showsReport)
        XCTAssertTrue(surface.showsWaveform)
        let largeSample = try XCTUnwrap(activity.content.state.island.sampledAt)
        try await until { (activity.content.state.island.sampledAt ?? .distantPast).timeIntervalSince(largeSample) > 0.25 }
        call.selectIslandLayout(.audio, callID: call.presentationID)
        try await until { activity.content.state.island.layout == .audio }
        let mediumSample = try XCTUnwrap(activity.content.state.island.sampledAt)
        try await until { (activity.content.state.island.sampledAt ?? .distantPast).timeIntervalSince(mediumSample) > 0.25 }
        XCTAssertEqual(activity.content.state.documentID, "fixture-plan")
        let snapshot = try await stats()
        XCTAssertEqual(snapshot["sessions"] as? Int, 1)
        XCTAssertGreaterThan(snapshot["inputBytes"] as? Int ?? 0, 0)
        XCTAssertTrue(call.active)
        await call.end()
    }
    func testReportWaitsForBackgroundAndUpdatedReportReopensAfterManualFold() async throws {
        let call = try await client()
        await CallDiagnostics.flush()
        try? FileManager.default.removeItem(at: lifecycleFile)
        try await call.startOrContinue()
        call.sceneChanged(.inactive)
        try await fixture("report")
        try await until { call.documents.contains { $0.id == "fixture-plan" } }
        try await until { Activity<CallAttributes>.activities.first?.content.state.documentID == "fixture-plan" }
        XCTAssertEqual(documentAlerts(), 0, "An inactive transition must not consume the background alert")
        call.sceneChanged(.background)
        try await until { self.documentAlerts() == 1 }
        try await until { Activity<CallAttributes>.activities.first?.content.state.island.layout == .conversation }
        call.selectIslandLayout(.audio, callID: call.presentationID)
        try await until { Activity<CallAttributes>.activities.first?.content.state.island.layout == .audio }
        let updated = "# 更新后的方案\n\n这是同一任务交付的第二版完整报告。"
        try await fixture("event", ["event":["type":"backend.result","callId":"fixture-plan","text":updated]])
        try await until { call.documents.last?.text == updated }
        try await until { self.documentAlerts() == 2 }
        try await until { Activity<CallAttributes>.activities.first?.content.state.island.layout == .conversation }
        let snapshot = try await stats()
        XCTAssertEqual(snapshot["sessions"] as? Int, 1)
        XCTAssertEqual((snapshot["acknowledgements"] as? [String])?.count, 0)
        await call.end()
    }
    func testBackgroundReportCanBeRecoveredFromPresentationWithoutRelayDelivery() async throws {
        let call = try await client()
        try? FileManager.default.removeItem(at: lifecycleFile)
        call.sceneChanged(.background)
        try await call.startOrContinue()
        try await fixture("report-poll-only")
        try await until { self.documentAlerts() == 1 }
        let activity = try XCTUnwrap(Activity<CallAttributes>.activities.first)
        try await until { activity.content.state.documentID == "fixture-poll-report" }
        XCTAssertEqual(activity.content.state.island.layout, .conversation)
        let snapshot = try await stats()
        XCTAssertEqual(snapshot["sessions"] as? Int, 1)
        XCTAssertGreaterThan(snapshot["presentationRequests"] as? Int ?? 0, 0)
        XCTAssertEqual((snapshot["acknowledgements"] as? [String])?.count, 0)
        XCTAssertTrue(call.active)
        await call.end()
    }
    func testReportPresentationRejectsCosmeticRefreshButMuteTakesEffectImmediately() async throws {
        let call = try await client()
        call.sceneChanged(.background)
        try await call.startOrContinue()
        try await fixture("report")
        let activity = try XCTUnwrap(Activity<CallAttributes>.activities.first)
        try await until { activity.content.state.documentID == "fixture-plan" }
        let caption = activity.content.state.caption
        try await fixture("event", ["event":["type":"transcript","role":"user","text":"报告已到达之后的新一句话","final":true]])
        try await until { call.conversation.turns.last?.text == "报告已到达之后的新一句话" }
        call.publishIslandActivity()
        XCTAssertNotEqual(call.activityState.caption, caption)
        XCTAssertEqual(activity.content.state.caption, caption)
        XCTAssertEqual(activity.content.state.island.layout, .conversation)
        call.toggleMute()
        try await until { activity.content.state.muted }
        XCTAssertTrue(call.muted)
        await call.end()
    }
    func testSpeakerRelayShowsEveryHumanIdentityAndListenOnlyWithoutStoppingCapture() async throws {
        let call = try await client()
        try await fixture("speaker-mode")
        try await call.startOrContinue()
        try await until { try await self.stats()["playbackStarts"] as? Int ?? 0 >= 1 && call.phase == .listening }
        let before = try await stats()["inputBytes"] as? Int ?? 0
        try await fixture("speakers-demo")
        try await until { call.conversation.turns.filter { $0.role == "user" }.count == 2 }
        XCTAssertEqual(call.conversation.current.filter { $0.role == "user" }.count, 2)
        XCTAssertEqual(call.conversation.current.first?.label, "天懿 · Speaker A")
        XCTAssertEqual(call.conversation.current.last?.label, "可能是 小林 · Speaker B")
        try await until { call.conversation.listenOnly }
        XCTAssertEqual(call.statusLine, "只听不答")
        XCTAssertTrue(call.conversation.current.last?.listenOnly == true)
        XCTAssertEqual(call.activityState.captionSpeaker, "可能是 小林 · Speaker B")
        try await fixture("event", ["event":["type":"transcript","role":"user","text":"Provider duplicate must stay hidden","final":true]])
        try await fixture("event", ["event":["type":"speaker.asr-reconnecting"]])
        try await until { call.statusLine == "识别恢复中" }
        XCTAssertEqual(call.conversation.turns.filter { $0.role == "user" }.count, 2)
        try await fixture("event", ["event":["type":"speaker.asr-recovered"]])
        try await until { call.statusLine == "识别已恢复" }
        try await until { try await self.stats()["inputBytes"] as? Int ?? 0 > before + 1920 }
        XCTAssertTrue(call.active)
        try await fixture("audio")
        try await until { call.phase == .speaking }
        XCTAssertFalse(call.conversation.listenOnly)
        await call.end()
    }
    func testLongAssistantReplyGetsReaderWithoutSendingInventedBackendReceipt() async throws {
        let call = try await client(); call.avatar.stage(true)
        try await call.startOrContinue()
        let text = "# 完整安排\n\n" + String(repeating: "这是一份本地方案。", count: 140)
        try await fixture("event", ["event":["type":"transcript","role":"assistant","text":text,"final":true]])
        try await until { call.documents.contains(where: { !$0.serverOwned }) }
        let document = try XCTUnwrap(call.documents.first(where: { !$0.serverOwned }))
        XCTAssertEqual(document.text, text)
        XCTAssertEqual(call.conversation.turns.last?.documentID, document.id)
        try await until {
            let requests = try await self.stats()["avatarRequests"] as? [[String: Any]] ?? []
            return requests.contains { request in (request["turns"] as? [[String: Any]] ?? []).contains { $0["role"] as? String == "assistant" && ($0["text"] as? String)?.count == 600 } }
        }
        await call.resultWasShown(document.id)
        let snapshot = try await stats()
        XCTAssertEqual((snapshot["acknowledgements"] as? [String])?.count, 0)
        await call.end()
    }
    func testCameraPhotoUsesCurrentCallBeforeAskingQuestion() async throws {
        try await checkPhotoFlow(direct: false)
    }
    func testNativeVisionPhotoUsesTheSelectedCallWithoutABoard() async throws {
        try await checkPhotoFlow(direct: true)
    }
    func testPhotoFileStillWorksAlongsideInCallCapture() async throws {
        try await checkPhotoFlow(direct: true, album: true)
    }
    private func checkPhotoFlow(direct: Bool, album: Bool = false) async throws {
        let call = try await client()
        #if targetEnvironment(simulator)
        let cameraAccess = AVCaptureDevice.authorizationStatus(for: .video)
        defer {
            XCTAssertEqual(AVCaptureDevice.authorizationStatus(for: .video), cameraAccess)
            XCTAssertEqual(UIApplication.shared.applicationState, .active, "A simulated camera must not prompt for hardware access")
        }
        #endif
        if !direct { try await fixture("board-mode") }
        call.model = direct ? try XCTUnwrap(VoiceModel(rawValue: "seedrealtime")) : .seeduplex
        try await call.startOrContinue()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web)
        web.frame = window.bounds
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
            host.dispose()
            web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page)
        }
        try await until { host.ready }
        // Simulator has no physical cameras. Exercise the actual WebKit controls
        // with two distinguishable lenses on the existing native camera contract.
        let installed = try await web.evaluateJavaScript("""
            // Keep the JS wrappers alive across camera frames. WebKit can otherwise
            // recreate messageHandlers after collection and lose its test override.
            const cameraBridge = window.webkit;
            const cameraHandlers = cameraBridge.messageHandlers;
            const native = cameraHandlers.voice;
            const originalPost = native.postMessage.bind(native);
            window.lenses = []; window.layouts = []; window.stills = [];
            Object.defineProperty(cameraHandlers, 'voice', {configurable:true, value:{postMessage(msg) {
                if (msg.action === 'cameraStart') { window.lenses.push(msg.payload.facing); return Promise.resolve({canFlip:true}); }
                if (msg.action === 'cameraStop') return Promise.resolve({});
                if (msg.action === 'cameraLayout') { window.layouts.push(msg.payload); return Promise.resolve({layer:true}); }
                if (msg.action === 'cameraFrame') {
                    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 120;
                    const ctx = canvas.getContext('2d'); ctx.fillStyle = window.lenses.at(-1) === 'user' ? 'orange' : 'navy';
                    ctx.fillRect(0,0,160,120); return Promise.resolve({jpeg:canvas.toDataURL('image/jpeg').split(',')[1]});
                }
                if (msg.action === 'uploadReference' && msg.payload.still) window.stills.push(msg.payload);
                return originalPost(msg);
            }}});
            // Keep the result bridgeable to Swift.
            window.webkit.messageHandlers === cameraHandlers &&
            window.webkit.messageHandlers.voice !== native &&
                typeof window.webkit.messageHandlers.voice.postMessage === 'function';
            """)
        XCTAssertEqual(installed as? Bool, true)
        if direct {
            try await until { try await web.evaluateJavaScript("Boolean(document.querySelector('#callPill button[aria-label=分享相机]:enabled'))") as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('#callPill button[aria-label=分享相机]').click()")
            try await until { try await web.evaluateJavaScript("Boolean(document.querySelector('.camera-slot .photo-camera img')?.naturalWidth && document.querySelector('.camera-flip:enabled'))") as? Bool == true }
            // This App draws the live picture itself: the page says where, with its buttons cut out (the lens switch, and the
            // 主动说话 light where the model has it; the call bar's camera button stops sharing).
            try await until { try await web.evaluateJavaScript("window.layouts.some(l => l.visible && l.rect[2] > 100 && l.rect[3] > 100 && l.holes.length >= 1 && l.radius > 0)") as? Bool == true }
            // Live video starts on the front camera. Still photos continue to use the rear camera.
            let initialFacing = try await web.evaluateJavaScript("window.lenses.join(',')") as? String
            XCTAssertEqual(initialFacing, "user")
            _ = try await web.evaluateJavaScript("document.querySelector('.camera-flip').click()")
            try await until { try await web.evaluateJavaScript("""
                window.lenses.join(',') === 'user,environment' && document.querySelector('.camera-shutter') === null && document.querySelector('#callPill button[aria-label=关闭相机分享]:enabled') !== null &&
                document.querySelector('.camera-slot').getBoundingClientRect().bottom <= document.querySelector('.chat-panel .board-now, .chat-panel .conversation').getBoundingClientRect().top + 2 &&
                getComputedStyle(document.querySelector('.photo-camera img')).objectFit === 'cover' &&
                document.querySelector('dialog[open]') === null
                """) as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('#callPill button[aria-label=关闭相机分享]').click()")
            try await until { try await web.evaluateJavaScript("!document.querySelector('.photo-camera') && Boolean(document.querySelector('#callPill button[aria-label=分享相机]'))") as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('#textToggle').click()")
            try await until { try await web.evaluateJavaScript("Boolean(document.querySelector('#steerForm button[aria-label=添加图片]:enabled'))") as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('#steerText').value='这是什么？'")
            if !album {
                _ = try await web.evaluateJavaScript("document.querySelector('#steerForm button[aria-label=添加图片]').click()")
                try await until { try await web.evaluateJavaScript("Boolean(document.querySelector('.photo-options button'))") as? Bool == true }
                _ = try await web.evaluateJavaScript("document.querySelector('.photo-options button').click()")
            }
        } else {
            try await until { try await web.evaluateJavaScript("Boolean(document.querySelector('#callPill button[aria-label=\"拍一张给 V 看\"]:enabled'))") as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('#callPill button[aria-label=\"拍一张给 V 看\"]').click()")
        }
        if album {
            _ = try await web.callAsyncJavaScript("""
                const canvas = document.createElement('canvas');
                canvas.width = 640; canvas.height = 480;
                const paint = canvas.getContext('2d');
                paint.fillStyle = 'orange'; paint.fillRect(40, 40, 240, 160);
                const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
                const files = new DataTransfer();
                files.items.add(new File([blob], 'sample.png', {type: 'image/png'}));
                const camera = document.querySelector('#steerForm input[type=file]');
                camera.files = files.files;
                camera.dispatchEvent(new Event('change', {bubbles: true}));
                return true;
                """, arguments: [:], in: nil, in: .page)
        } else {
            try await until { try await web.evaluateJavaScript("""
                window.lenses.at(-1) === 'environment' && window.stills.length === 0 &&
                document.querySelector('.camera-shutter:enabled') !== null && document.querySelector('.camera-live') === null
                """) as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('.camera-shutter').click()")
        }
        let retained = try await web.evaluateJavaScript("window.webkit.messageHandlers === cameraHandlers && cameraHandlers.voice !== native")
        XCTAssertEqual(retained as? Bool, true, "The simulated camera must remain installed through capture")
        try await until { try await web.evaluateJavaScript("window.stills.length === 1 && atob(window.stills[0].jpeg).length <= 262144") as? Bool == true }
        if direct {
            try await until { (try await self.stats()["uploadedPhotoBytes"] as? Int ?? 0) > 0 }
            try await until { try await web.evaluateJavaScript("""
                window.stills[0].attachment === true && document.querySelector('#steerText').value === '这是什么？' &&
                document.querySelectorAll('.turn.user.photo-turn').length === 1 &&
                document.querySelector('.photo-turn[data-status=sent] .photo-bubble img')?.naturalWidth > 0
                """) as? Bool == true }
            _ = try await web.evaluateJavaScript("document.querySelector('#steerForm').requestSubmit()")
        }
        try await until { !(try await self.stats()["supplements"] as? [[String: Any]] ?? []).isEmpty }
        let result = try await stats()
        XCTAssertGreaterThan(result["uploadedPhotoBytes"] as? Int ?? 0, 0)
        // The typed question when one was typed; otherwise the page's own default for a model without the camera.
        XCTAssertEqual((result["supplements"] as? [[String: String]])?.map { $0["text"] }, [direct ? "这是什么？" : "你看看我拍的这张照片。"])
        await call.end()
    }
    func testCallBoardReachesThePageThroughTheBridge() async throws {
        let call = try await client()
        try await fixture("board-mode")
        try await call.startOrContinue()
        let host = H5WebHost(call:call,onError:{ XCTFail($0) })
        host.latest = H5Snapshot.make(call,visible:true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene:scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds
        defer { window.isHidden = true; previous?.makeKeyAndVisible(); host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName:"voice",contentWorld:.page) }
        try await until { host.ready }
        try await fixture("event", ["event":["type":"transcript","role":"user","text":"给我讲讲故宫","final":true]])
        try await fixture("event", ["event":["type":"transcript","role":"assistant","text":"故宫在北京中轴线上，先看太和殿。","final":true]])
        // The page asks over the bridge, the native client relays it, and the picture and its photograph are shown.
        try await until({
            host.update(H5Snapshot.make(call,visible:true),foreground:true)
            let title = try? await web.evaluateJavaScript("document.querySelector('.board-title')?.textContent ?? ''") as? String
            let photo = try? await web.evaluateJavaScript("Boolean(document.querySelector('.board-print img')?.naturalWidth)") as? Bool
            return title == "Fixture 画面" && photo == true
        }, timeout:15)
        // What the board looks like in the app's own WebKit (opt-in, for review).
        if ProcessInfo.processInfo.environment["VVOICE_BOARD_SNAPSHOT"] == "1" {
            try await Task.sleep(for:.seconds(2))
            let image = try await web.takeSnapshot(configuration:nil)
            try image.pngData()?.write(to:FileManager.default.urls(for:.cachesDirectory,in:.userDomainMask)[0].appendingPathComponent("board.png"))
        }
        try await fixture("event", ["event":["type":"transcript","role":"user","text":"刚才那张图呢？","final":true]])
        try await until {
            host.update(H5Snapshot.make(call,visible:true),foreground:true)
            return (try? await web.evaluateJavaScript("Boolean(document.querySelector('.conversation-toggle, .board-now'))") as? Bool) == true
        }
        _ = try await web.evaluateJavaScript("document.querySelector('.conversation-toggle, .board-now').click()")
        try await until {
            (try? await web.evaluateJavaScript("Boolean(document.querySelector('.conversation-photos img')?.naturalWidth)") as? Bool) == true
        }
        _ = try await web.evaluateJavaScript("document.querySelector('.conversation-photos [role=button]').click()")
        try await until {
            (try? await web.evaluateJavaScript("Boolean(document.querySelector('.board-viewer img')?.naturalWidth)") as? Bool) == true
        }
        let state = try await stats()
        XCTAssertGreaterThan((state["boardRequests"] as? [[String: Any]])?.count ?? 0, 0)
        XCTAssertEqual(state["boardImages"] as? [String], ["fixture-print"])
        await call.end()
    }
    func testPendingDialPublishesCallingBeforeAudioIsReady() async throws {
        let call = try await client()
        try await fixture("slow-session", ["ms":1200])
        let connecting = Task { try await call.startOrContinue() }
        try await until { Activity<CallAttributes>.activities.contains { $0.content.state.phase == .connecting } }
        XCTAssertEqual(call.phase, .connecting)
        XCTAssertEqual(call.activityState.phase.title, "正在呼叫 V")
        let snapshot = try await stats()
        XCTAssertEqual(snapshot["inputBytes"] as? Int, 0)
        try await connecting.value
        XCTAssertEqual(call.phase, .listening)
        await call.end()
    }
    func testColdIntentShowsCallingWhileOldActivityRetirementIsBlocked() async throws {
        @MainActor final class RetirementGate {
            var started = false
            var continuation: CheckedContinuation<Void, Never>?
            func wait() async { started = true; await withCheckedContinuation { continuation = $0 } }
            func release() { continuation?.resume(); continuation = nil }
        }
        try await fixture("reset"); try await fixture("slow-session", ["ms": 1200])
        let store = BindingStore(service: "com.versa.vvoice.intent-startup.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: "v_voice_access=fixture-cookie"))
        let gate = RetirementGate(), api = VoiceAPI(store: store)
        let call = CallCoordinator(api: api, retireActivities: { await gate.wait() })
        let previousModel = call.model; call.model = .seeduplex
        defer { gate.release(); call.model = previousModel }
        addTeardownBlock { await MainActor.run { gate.release() }; await call.end(); await MainActor.run { store.remove() } }
        let started = ProcessInfo.processInfo.systemUptime
        let connecting = Task { try await call.startOrContinue(fromIntent: true) }
        try await until { gate.started && Activity<CallAttributes>.activities.contains { $0.attributes.callID == call.presentationID } }
        let feedbackMS = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
        XCTAssertLessThan(feedbackMS, 1000, "Initial feedback must not wait for stale activity retirement or network readiness")
        XCTAssertNotNil(gate.continuation, "Retirement must still be blocked when new feedback is already present")
        XCTAssertEqual(call.phase, .connecting)
        CallDiagnostics.record("intent.fixture-feedback", code: "ms=\(feedbackMS)")
        gate.release(); try await connecting.value; await call.end()
    }
    func testLifecycleDiagnosticsKeepOrderedMonotonicStartupStages() async throws {
        CallDiagnostics.record("intent.fixture.begin")
        CallDiagnostics.record("intent.fixture.created")
        await CallDiagnostics.flush()
        let rows = try JSONDecoder().decode([[String: String]].self, from: Data(contentsOf: lifecycleFile))
        let stages = rows.filter { ["intent.fixture.begin", "intent.fixture.created"].contains($0["event"] ?? "") }.suffix(2)
        XCTAssertEqual(stages.compactMap { $0["event"] }, ["intent.fixture.begin", "intent.fixture.created"])
        XCTAssertEqual(stages.compactMap { $0["uptimeMS"].flatMap(Int.init) }.count, 2)
    }
    func testBackgroundConnectionAndLongReplyRequestAttentionWithoutAnotherCall() async throws {
        let call = try await client()
        let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("VVoiceCallLifecycle.json")
        func attention() -> [String] {
            let rows = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([[String: String]].self, from: $0) } ?? []
            return rows.filter { $0["event"] == "island.attention.requested" }.compactMap { $0["code"] }
        }
        // This is only the simulator fixture client's cache, never a real binding.
        await CallDiagnostics.flush()
        try? FileManager.default.removeItem(at: file)
        call.sceneChanged(.background)
        try await call.startOrContinue()
        try await until { attention() == ["connected"] }
        XCTAssertEqual(call.activityState.island.layout, .audio)
        let text = "# 完整安排\n\n" + String(repeating: "这是一份本地方案。", count: 140)
        try await fixture("event", ["event":["type":"transcript","role":"assistant","text":text,"final":true]])
        try await until { attention() == ["connected", "document"] }
        try await until { Activity<CallAttributes>.activities.first?.content.state.island.layout == .conversation }
        XCTAssertEqual(call.activityState.island.layout, .conversation)
        let document = try XCTUnwrap(call.documents.last)
        call.selectIslandLayout(.audio, callID: call.presentationID)
        try await call.startOrContinue()
        call.publishIslandActivity()
        try await until { Activity<CallAttributes>.activities.first?.content.state.island.layout == .audio }
        try await until { try await self.stats()["inputBytes"] as? Int ?? 0 > 1920 }
        XCTAssertEqual(attention(), ["connected", "document"])
        XCTAssertEqual(call.activityState.island.layout, .audio)
        let snapshot = try await stats()
        XCTAssertEqual(snapshot["sessions"] as? Int, 1)
        await call.resultWasShown(document.id)
        let receipts = try await stats()
        XCTAssertEqual((receipts["acknowledgements"] as? [String])?.count, 0)
        await call.end()
    }
    func testSampleComparisonCannotDeactivateAnActionButtonCall() async throws {
        let call = try await client()
        let playback = ComparisonPlayback()
        let manifest = try await call.api.call("comparison")
        XCTAssertEqual((manifest["scenes"] as? [[String: Any]])?.count, 1)
        await playback.play("sample-a", call: call)
        XCTAssertEqual(playback.playing, "sample-a")
        try await call.startOrContinue()
        playback.stop(callActive: call.active)
        try await until { try await self.stats()["inputBytes"] as? Int ?? 0 > 1920 }
        XCTAssertNil(playback.playing)
        await playback.play("sample-a", call: call)
        XCTAssertNil(playback.playing)
        XCTAssertTrue(call.active)
        await call.end()
    }
    func testAudioProgressReportsHeardAndWaitingAudioToThePage() async throws {
        let call = try await client()
        try await call.startOrContinue()
        try await fixture("audio", ["ms":5000])
        try await until { ((try? call.audioProgress(owner: call.presentationID))?["outputBytes"] as? Int ?? 0) > 0 }
        let progress = try call.audioProgress(owner: call.presentationID)
        let received = try XCTUnwrap(progress["outputBytes"] as? Int), waiting = try XCTUnwrap(progress["queuedBytes"] as? Int)
        XCTAssertGreaterThan(received, 0); XCTAssertLessThanOrEqual(waiting, received)
        XCTAssertThrowsError(try call.audioProgress(owner: "another page"))
        await call.end()
    }
    func testNativeDuplexReplacesOnlyOldResponseAndKeepsCaptureAndHangup() async throws {
        let call = try await client()
        try await fixture("native-mode"); call.model = .seeduplex
        try await call.startOrContinue()
        try await until { call.phase == .listening }
        let request = try await stats()["lastSessionRequest"] as? [String: Any]
        XCTAssertEqual(request?["inputPolicy"] as? String, "native")
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await until { call.phase == .speaking }
        let inputBefore = try await stats()["inputBytes"] as? Int ?? 0
        try await fixture("audio", ["ms":240,"responseId":"new"])
        try await until({ call.phase == .listening }, timeout: 2)
        // Late old audio and completion must not revive its five-second tail.
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(call.phase, .listening)
        let afterReplacement = try await stats()["inputBytes"] as? Int ?? 0
        XCTAssertGreaterThan(afterReplacement, inputBefore)
        try await fixture("end")
        try await until { call.phase == .ended }
    }
    func testNativeNoticeCannotEraseResponseOwnershipBeforeReplacement() async throws {
        let call = try await client()
        try await fixture("native-mode"); call.model = .seeduplex
        try await call.startOrContinue()
        try await until { call.phase == .listening }
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await until { call.phase == .speaking }
        let inputBefore = try await stats()["inputBytes"] as? Int ?? 0
        // Cached tool-start/progress clips have no provider response ID.
        try await fixture("audio", ["ms":240])
        try await fixture("audio", ["ms":240,"responseId":"new"])
        try await until({ call.phase == .listening }, timeout: 2)
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertEqual(call.phase, .listening)
        let inputAfter = try await stats()["inputBytes"] as? Int ?? 0
        XCTAssertGreaterThan(inputAfter, inputBefore)
    }
    func testConfirmedClearCannotReplayRetiredResponse() async throws {
        let call = try await client()
        try await fixture("native-mode"); call.model = .seeduplex
        try await call.startOrContinue()
        try await until { call.phase == .listening }
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await until { call.phase == .speaking }
        try await fixture("event", ["event":["type":"audio.clear","retiredResponseId":"old"]])
        try await until({ call.phase == .listening }, timeout: 1)
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertEqual(call.phase, .listening)
        try await fixture("audio", ["ms":240,"responseId":"new"])
        try await until({ call.phase == .listening }, timeout: 2)
    }
    func testOldScopedClearCannotStopNewNativeReply() async throws {
        let call = try await client()
        try await fixture("native-mode"); call.model = .seeduplex
        try await call.startOrContinue()
        try await until { call.phase == .listening }
        try await fixture("audio", ["ms":5000,"responseId":"old"])
        try await until { call.phase == .speaking }
        try await fixture("audio", ["ms":800,"responseId":"new"])
        try await fixture("event", ["event":["type":"audio.clear","retiredResponseId":"old"]])
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(call.phase, .speaking, "late old clear cannot clear the current new response")
        try await until({ call.phase == .listening }, timeout: 2)
    }
    func testHiddenGrokPreferenceRefreshesIntoSharedH5WithoutDialing() async throws {
        let call = try await client()
        call.model = .grok
        try await fixture("production-models")
        await call.refreshOptions()
        XCTAssertEqual(call.model, .seeduplex)
        XCTAssertFalse(call.modelOptions.contains { $0.id == "grok" })
        XCTAssertTrue(call.grokVoices.isEmpty)
        let snapshot = H5Snapshot.make(call, visible: true)
        XCTAssertFalse((snapshot["models"] as? [[String: Any]] ?? []).contains { $0["id"] as? String == "grok" })
        let state = try await stats()
        XCTAssertEqual(state["sessions"] as? Int, 0)
        try await fixture("test-models")
        await call.refreshOptions()
        XCTAssertTrue(call.modelOptions.contains { $0.id == "grok" && $0.available })
    }
    func testRelayVoiceSelectionComesFromCatalogAndReachesFastDial() async throws {
        let defaultsKey = "catalogVoiceSelections"
        let previous = UserDefaults.standard.object(forKey: defaultsKey)
        UserDefaults.standard.removeObject(forKey: defaultsKey)
        defer { UserDefaults.standard.set(previous, forKey: defaultsKey) }

        let call = try await client()
        try await fixture("fast-mode")
        await call.refreshOptions()
        call.model = try XCTUnwrap(call.modelOptions.first { $0.id == "future-relay-model" }?.nativeModel)
        XCTAssertEqual(call.catalogVoices.map(\.id), ["bright", "warm"])
        XCTAssertEqual(call.catalogVoice, "bright")
        call.catalogVoice = "warm"
        call.catalogVoice = "missing"
        XCTAssertEqual(call.catalogVoice, "warm")

        try await call.startOrContinue()
        let dial = try await stats()
        XCTAssertEqual(dial["fastDials"] as? Int, 1)
        XCTAssertEqual((dial["lastSessionRequest"] as? [String: Any])?["voice"] as? String, "warm")
        await call.end()
    }
    func testGrokVoiceChoiceIsSentAndGPTNativeOptionIsAvailable() async throws {
        let call = try await client()
        await call.refreshOptions()
        XCTAssertEqual(call.grokVoices.map(\.id), ["iris", "eve"])
        XCTAssertEqual(call.modelOptions.first(where: { $0.id == "gpt-live" })?.nativeModel, .gptLive)
        call.model = .grok; call.grokVoice = "eve"
        try await call.startOrContinue()
        let request = try await stats()["lastSessionRequest"] as? [String: Any]
        XCTAssertEqual(request?["voice"] as? String, "eve")
        XCTAssertEqual(request?["model"] as? String, "grok")
        XCTAssertNil(request?["inputPolicy"])
        await call.end()
    }
    func testBoundActionButtonCapturePlaybackMuteRepeatTriggerAndRedial() async throws {
        let call = try await client()
        defer { call.forget() }
        XCTAssertFalse(call.needsSetup)
        XCTAssertTrue(call.activitiesEnabled)
        try await call.startOrContinue(fromIntent: true)
        try await until { try await self.stats()["inputBytes"] as? Int ?? 0 > 1920 }
        try await call.startOrContinue(fromIntent: true)
        let snapshot1 = try await stats()
        XCTAssertEqual(snapshot1["sessions"] as? Int, 1)
        call.toggleMute(); XCTAssertTrue(call.muted)
        let zeroBefore = try await stats()["zeroBytes"] as? Int ?? 0
        try await until { try await self.stats()["zeroBytes"] as? Int ?? 0 > zeroBefore + 1920 }
        try await call.startOrContinue(fromIntent: true); XCTAssertFalse(call.muted)
        try await fixture("audio")
        try await until { call.phase == .speaking }
        try await until { call.phase == .listening }
        // A later response must enter speaking again after the player drains.
        try await fixture("audio"); try await until { call.phase == .speaking }
        await call.end(); XCTAssertEqual(call.phase, .ended)
        try await until { (try await self.stats())["active"] is NSNull }
        let snapshot2 = try await stats()
        XCTAssertNil(snapshot2["active"] as? String)
        let finalBytes = try await stats()["inputBytes"] as? Int
        try await Task.sleep(for: .milliseconds(350))
        let snapshot3 = try await stats()
        XCTAssertEqual(snapshot3["inputBytes"] as? Int, finalBytes)
        try await call.startOrContinue(fromIntent: true)
        let snapshot4 = try await stats()
        XCTAssertEqual(snapshot4["sessions"] as? Int, 2)
        // A new relay restarts audio sequence numbers; greeting must still play.
        try await until { try await self.stats()["playbackStarts"] as? Int ?? 0 > (snapshot3["playbackStarts"] as? Int ?? 0) }
        await call.end()
    }
    func testNaturalHangupWaitsForOutputAndStopsCapture() async throws {
        let call = try await client()
        try await call.startOrContinue()
        try await fixture("end")
        try await until { call.phase == .ended }
        try await until { (try await self.stats())["active"] is NSNull }
        let snapshot5 = try await stats()
        XCTAssertNil(snapshot5["active"] as? String)
        call.forget()
    }
    func testSocketLossReconnectsWithoutRepeatingGreeting() async throws {
        let call = try await client()
        try await call.startOrContinue()
        try await until { try await self.stats()["greetings"] as? Int == 1 }
        try await fixture("drop")
        try await until { try await self.stats()["sessions"] as? Int == 2 }
        try await until { call.phase == .listening }
        let snapshot6 = try await stats()
        XCTAssertEqual(snapshot6["greetings"] as? Int, 1)
        XCTAssertEqual(snapshot6["closeAttempts"] as? Int, 0); XCTAssertEqual(snapshot6["redialCloses"] as? Int, 1)
        let starts = snapshot6["playbackStarts"] as? Int ?? 0
        try await fixture("audio")
        try await until { try await self.stats()["playbackStarts"] as? Int ?? 0 > starts }
        await call.end(); call.forget()
    }
    func testDroppedCallRedialsAsARedialWithWhereVLeftOff() async throws {
        let call = try await client()
        try await fixture("fast-mode"); try await fixture("runtime-mode")
        await call.refreshOptions(); call.model = .seeduplex
        try await call.startOrContinue()
        let before = try await stats()
        let first = try XCTUnwrap(before["active"] as? String)
        try await fixture("drop")
        try await until { try await self.stats()["sessions"] as? Int == 2 }
        try await until { call.phase == .listening }
        let after = try await stats()
        // The service's dial closes the dropped call as a redial; a close request first would end it as a hang-up.
        XCTAssertEqual(after["closeAttempts"] as? Int, 0)
        let request = try XCTUnwrap(after["lastSessionRequest"] as? [String: Any])
        XCTAssertEqual(request["nativeFeatures"] as? String, "caption,resume")
        let resumed = try XCTUnwrap((request["resumed"] as? String)?.data(using: .utf8))
        XCTAssertEqual((try JSONSerialization.jsonObject(with: resumed) as? [String: Any])?["previousCall"] as? String, first)
        await call.end(); call.forget()
    }
    private func resumedCall(_ request: [String: Any]?) -> String? {
        if let object = request?["resumed"] as? [String: Any] { return object["previousCall"] as? String }
        guard let data = (request?["resumed"] as? String)?.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["previousCall"] as? String
    }
    /// 12/03 on a real iPhone (reproduced here with the local fixture, not a hardware test): after airplane mode new
    /// sockets failed for several seconds while HTTP over a proxy's open connection still answered. The first
    /// failure set the one-connection dial aside, the redial went the two-step way without `resumed`, and three
    /// attempts in seven seconds ran out.
    func testRedialKeepsTheOneConnectionDialWhileNewSocketsStillFail() async throws {
        let call = try await client()
        try await fixture("fast-mode"); try await fixture("runtime-mode")
        await call.refreshOptions(); call.model = .seeduplex
        try await call.startOrContinue()
        let opened = try await stats(); let first = try XCTUnwrap(opened["active"] as? String)
        try await fixture("fail-sockets", ["count": 3])
        try await fixture("drop")
        try await until({ try await self.stats()["sessions"] as? Int == 2 }, timeout: 25)
        try await until { call.phase == .listening }
        let after = try await stats()
        XCTAssertEqual(after["failedSockets"] as? Int, 3)
        XCTAssertEqual(after["sessionRequests"] as? Int, 0, "never the two-step dial")
        XCTAssertEqual(after["closeAttempts"] as? Int, 0)
        XCTAssertEqual(resumedCall(after["lastSessionRequest"] as? [String: Any]), first)
        await call.end(); call.forget()
    }
    /// A redial whose call was reserved and then lost its socket: that call is not hung up (the next dial closes it
    /// as a redial), and the call that connects still names the call that was lost first.
    func testRedialAfterAReservedAttemptFailsStillResumesTheLostCall() async throws {
        let call = try await client()
        try await fixture("fast-mode"); try await fixture("runtime-mode")
        await call.refreshOptions(); call.model = .seeduplex
        try await call.startOrContinue()
        let opened = try await stats(); let first = try XCTUnwrap(opened["active"] as? String)
        try await fixture("fail-sockets", ["count": 1, "after": "reservation"])
        try await fixture("drop")
        try await until({ try await self.stats()["sessions"] as? Int == 3 }, timeout: 20)
        try await until { call.phase == .listening }
        let after = try await stats()
        XCTAssertEqual(after["closeAttempts"] as? Int, 0, "the reserved attempt is not hung up")
        XCTAssertEqual(resumedCall(after["lastSessionRequest"] as? [String: Any]), first)
        await call.end(); call.forget()
    }
    /// The two-step dial (an older binding, or after the service set the one-connection dial aside) carries
    /// `resumed` too, and a relay socket that fails after a good reservation is tried again without hanging up.
    func testTwoStepRedialCarriesResumedAndSurvivesAFailedRelay() async throws {
        let call = try await client()
        try await fixture("runtime-mode")
        await call.refreshOptions(); call.model = .seeduplex
        try await call.startOrContinue()
        let opened = try await stats(); let first = try XCTUnwrap(opened["active"] as? String)
        try await fixture("fail-sockets", ["count": 1])
        try await fixture("drop")
        try await until({ try await self.stats()["sessions"] as? Int == 3 }, timeout: 20)
        try await until { call.phase == .listening }
        let after = try await stats()
        XCTAssertEqual(after["failedSockets"] as? Int, 1)
        XCTAssertEqual(after["closeAttempts"] as? Int, 0, "the reserved call whose relay failed is not hung up")
        XCTAssertEqual(after["redialCloses"] as? Int, 2)
        XCTAssertEqual(resumedCall(after["lastSessionRequest"] as? [String: Any]), first)
        await call.end(); call.forget()
    }
    func testEndDuringConnectionDoesNotResurrectCall() async throws {
        let call = try await client()
        try await fixture("slow-session")
        let opening = Task { try await call.startOrContinue() }
        try await until { try await self.stats()["active"] as? String != nil }
        await call.end()
        do { try await opening.value } catch { call.report(error) }
        XCTAssertTrue(call.detail.contains("通话已结束"))
        XCTAssertFalse(call.active)
        let snapshot7 = try await stats()
        XCTAssertNil(snapshot7["active"] as? String)
        call.forget()
    }
    func testMutedCallStaysMutedThroughTransportRecovery() async throws {
        let call = try await client(); try await call.startOrContinue()
        call.toggleMute(); XCTAssertTrue(call.muted)
        try await fixture("drop")
        try await until { try await self.stats()["sessions"] as? Int == 2 }
        try await until { call.phase == .muted }
        XCTAssertTrue(call.muted)
        let zeros = try await stats()["zeroBytes"] as? Int ?? 0
        try await until { try await self.stats()["zeroBytes"] as? Int ?? 0 > zeros + 1920 }
    }
    func testProviderRecoveryUsesRealStateAndDoesNotRedial() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await fixture("provider-reconnecting")
        try await until { call.phase == .reconnecting }
        try await fixture("provider-recovered")
        try await until { call.phase == .listening }
        let current = try await stats(); XCTAssertEqual(current["sessions"] as? Int, 1)
    }
    func testMixingKeepsHeadsetsAndDefaultsToSpeakerOnlyOnBuiltInRoutes() {
        let mixed: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetoothHFP]
        for route: AVAudioSession.Port in [.headphones, .bluetoothHFP, .bluetoothLE, .bluetoothA2DP, .usbAudio] {
            XCTAssertEqual(VoiceAudio.callOptions(outputs: [route]), mixed)
        }
        for routes: [AVAudioSession.Port] in [[], [.builtInReceiver], [.builtInSpeaker]] {
            XCTAssertEqual(VoiceAudio.callOptions(outputs: routes), mixed.union(.defaultToSpeaker))
        }
    }
    func testHeadsetLossStopsAudioUntilManualResume() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await call.startOrContinue()
        NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: nil,
            userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
        try await until { call.phase == .interrupted }
        XCTAssertFalse(audio.isRunning)
        await call.resume()
        XCTAssertTrue(audio.isRunning)
        XCTAssertTrue(AVAudioSession.sharedInstance().categoryOptions.contains(.mixWithOthers))
    }
    func testCallKeepsMixingWhilePlayingAndCapturing() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await call.startOrContinue()
        let session = AVAudioSession.sharedInstance()
        XCTAssertEqual(session.category, .playAndRecord)
        XCTAssertEqual(session.mode, .voiceChat)
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers))
        XCTAssertFalse(session.categoryOptions.contains(.duckOthers))
        try await fixture("audio", ["ms": 8000])
        try await until { (audio.playbackSampleTime ?? 0) > 0 }
        let start = try XCTUnwrap(audio.playbackSampleTime)
        let before = try await stats()["inputFrames"] as? Int ?? 0
        try await Task.sleep(for: .seconds(7))
        let rendered = try XCTUnwrap(audio.playbackSampleTime) - start
        let after = try await stats()
        let captured = try XCTUnwrap(after["inputFrames"] as? Int) - before
        print("Mix check: rendered=\(rendered) captured=\(captured) otherAudio=\(session.isOtherAudioPlaying)")
        XCTAssertGreaterThan(rendered, 144000)
        XCTAssertGreaterThan(captured, 300)
        XCTAssertEqual(after["sessions"] as? Int, 1)
        XCTAssertTrue(audio.isRunning)
        XCTAssertTrue(session.categoryOptions.contains(.mixWithOthers))
        await call.end()
        XCTAssertFalse(audio.isRunning)
    }
    func testSyntheticSystemInterruptionPreservesMuteAndResumes() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await call.startOrContinue(); call.toggleMute()
        NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
        try await until { call.phase == .interrupted }; XCTAssertTrue(call.muted)
        XCTAssertFalse(audio.isRunning)
        await call.resume()
        try await until { call.phase == .muted }
        XCTAssertTrue(audio.isRunning)
        XCTAssertTrue(AVAudioSession.sharedInstance().categoryOptions.contains(.mixWithOthers))
    }
    func testReceivedResultsAreKeptInMemoryAndClearedOnHangup() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await fixture("result")
        try await until { call.resultID == "fixture-result" }
        XCTAssertTrue(call.resultText.contains("完整内容"))
        await call.end(); XCTAssertTrue(call.resultText.isEmpty); XCTAssertNil(call.resultID)
    }

    func testBackgroundReportOnlyAcknowledgesWhenActuallyOpenedAndKeepsCall() async throws {
        let call = try await client(); try await call.startOrContinue()
        call.sceneChanged(.background)
        try await fixture("report")
        try await until { call.documents.last?.id == "fixture-plan" }
        let snapshot = call.activityState
        XCTAssertEqual(snapshot.documentTitle, "今天的安排与建议")
        XCTAssertEqual(snapshot.documentID, "fixture-plan")
        XCTAssertLessThan(try JSONEncoder().encode(snapshot).count, 4_096)
        await call.resultWasShown("fixture-plan")
        let hidden = try await stats()
        XCTAssertEqual((hidden["acknowledgements"] as? [String])?.count, 0)
        call.sceneChanged(.active)
        async let first: Void = call.resultWasShown("fixture-plan")
        async let second: Void = call.resultWasShown("fixture-plan")
        _ = await (first, second)
        let opened = try await stats()
        XCTAssertEqual(opened["acknowledgements"] as? [String], ["fixture-plan"])
        XCTAssertNil(call.activityState.documentID)
        XCTAssertEqual(opened["sessions"] as? Int, 1)
        XCTAssertTrue(call.active)
        await call.end(); XCTAssertTrue(call.documents.isEmpty); XCTAssertTrue(call.conversation.turns.isEmpty)
    }
    func testOpeningNativeReportWhileCapturingKeepsSameCallAndAcknowledgesVisibleContent() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await fixture("report")
        try await until { call.documents.last?.id == "fixture-plan" }
        let document = try XCTUnwrap(call.documents.last)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let prior = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: CallDocumentReader(call: call, document: document))
        window.makeKeyAndVisible()
        defer { window.isHidden = true; prior?.makeKeyAndVisible() }
        try await until { (try await self.stats()["acknowledgements"] as? [String]) == ["fixture-plan"] }
        XCTAssertTrue(call.active, call.detail)
        let bytes = try await stats()["inputBytes"] as? Int ?? 0
        try await until { try await self.stats()["inputBytes"] as? Int ?? 0 > bytes + 9_600 }
        XCTAssertTrue(call.active, call.detail)
        let current = try await stats()
        XCTAssertEqual(current["sessions"] as? Int, 1)
    }
    func testCaptionPreviewCanBeHiddenWithoutStoppingAudio() async throws {
        let call = try await client(); try await call.startOrContinue()
        let prior = call.islandCaptions; defer { call.islandCaptions = prior }
        call.islandCaptions = true
        try await fixture("demo")
        // Await the actual rendered caption; a late greeting may satisfy the turn count first.
        try await until { call.activityState.caption.contains("日程") }
        call.islandCaptions = false
        XCTAssertTrue(call.activityState.caption.isEmpty)
        XCTAssertTrue(call.active)
        let before = try await stats()["inputBytes"] as? Int ?? 0
        try await until { try await self.stats()["inputBytes"] as? Int ?? 0 > before }
    }
    func testTypedSupplementUsesExistingOwnedSession() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await call.sendSupplement("下午留出半小时")
        XCTAssertEqual(call.conversation.turns.last?.text, "下午留出半小时")
        let current = try await stats()
        XCTAssertEqual(current["sessions"] as? Int, 1)
        XCTAssertEqual((current["supplements"] as? [[String: Any]])?.last?["mode"] as? String, "steer")
    }

    func testBackgroundReactionsPublishApprovedFramesAndReturnOwnershipToH5() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await until { call.phase == .listening && !call.conversation.turns.isEmpty }
        // Foreground uses real H5 receipts without starting a native Decision loop.
        call.islandDidDisplayReaction("reaction-2", owner: call.presentationID)
        XCTAssertEqual(call.avatar.pictureID, "reaction-2")
        let initial = try await stats()
        XCTAssertTrue((initial["avatarRequests"] as? [Any] ?? []).isEmpty)
        call.sceneChanged(.background)
        try await fixture("avatar-reply", ["picture":"reaction-10","continuations":["reaction-11"]])
        try await fixture("think")
        try await until { call.avatar.anchor == "reaction-10" && call.activityState.island.reactionID == "reaction-10" }
        try await until({ call.avatar.pictureID == "reaction-11" && call.activityState.island.reactionID == "reaction-11" }, timeout: 6)
        let background = try await stats()
        XCTAssertEqual(background["sessions"] as? Int, 1)
        XCTAssertGreaterThan(background["inputBytes"] as? Int ?? 0, 0)
        XCTAssertFalse((background["avatarEvents"] as? [[String: Any]] ?? []).contains { $0["type"] as? String == "avatar.displayed" }, "Publishing a widget snapshot is not proof that iOS displayed it")
        call.sceneChanged(.active)
        let count = (try await stats()["avatarRequests"] as? [Any])?.count
        try await fixture("demo")
        try await Task.sleep(for: .milliseconds(850))
        let foreground = try await stats()
        XCTAssertEqual((foreground["avatarRequests"] as? [Any])?.count, count)
        call.islandDidDisplayReaction("reaction-4", owner: call.presentationID)
        XCTAssertEqual(call.activityState.island.reactionID, "reaction-4")
        XCTAssertTrue(call.active)
    }

    func testBackgroundContinuesTheAlreadyDisplayedH5DecisionWithoutRequestingItTwice() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await until { call.phase == .listening && !call.conversation.turns.isEmpty }
        try await fixture("think")
        try await until { call.conversation.turns.last?.text == "本地测试" }
        let turns = call.conversation.turns.suffix(6).map { ["role":$0.role,"text":$0.text] }
        let decision = try await call.h5Cosmetic("avatar", body: ["revision":1,"turns":turns], owner: call.presentationID)
        call.islandDidDisplayReaction(try XCTUnwrap(decision["picture"] as? String), owner: call.presentationID)
        call.sceneChanged(.background)
        try await Task.sleep(for: .milliseconds(850))
        let resumed = try await stats()
        XCTAssertEqual((resumed["avatarRequests"] as? [Any])?.count, 1)
        try await until({ call.avatar.pictureID == "reaction-1" && call.activityState.island.reactionID == "reaction-1" }, timeout: 6)
        XCTAssertTrue(call.active)
    }

    func testSemanticReactionsUseApprovedContinuationsAndPauseWhenCovered() async throws {
        let call = try await client(); try await call.startOrContinue(); call.avatar.stage(true)
        try await fixture("demo")
        try await until { call.avatar.anchor == "reaction-0" }
        call.avatar.displayed(call.avatar.pictureID)
        try await until({ call.avatar.pictureID == "reaction-1" }, timeout: 6)
        let current = try await stats()
        XCTAssertTrue((current["avatarEvents"] as? [[String: Any]])?.contains(where: { $0["type"] as? String == "avatar.displayed" }) == true)
        call.avatar.cover(true)
        let count = (try await stats()["avatarRequests"] as? [Any])?.count
        try await fixture("think")
        try await Task.sleep(for: .milliseconds(800))
        let hidden = try await stats()
        XCTAssertEqual((hidden["avatarRequests"] as? [Any])?.count, count)
        XCTAssertTrue(call.active)
        call.avatar.cover(false)
        try await until { call.avatar.anchor == "reaction-0" }
        await call.end(); XCTAssertEqual(call.avatar.pictureID, "idle")
    }
    func testNewUserMeaningRejectsLateOldReaction() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await fixture("avatar-slow"); call.avatar.stage(true)
        try await until { (try await self.stats()["avatarRequests"] as? [Any])?.count == 1 }
        try await fixture("avatar-reply", ["picture":"reaction-10","continuations":["reaction-11"]])
        try await fixture("think")
        try await until { call.avatar.anchor == "reaction-10" }
        try await Task.sleep(for: .milliseconds(1300))
        XCTAssertEqual(call.avatar.anchor, "reaction-10")
        XCTAssertTrue(call.active)
    }

    func testAudioArrivingBeforeMicrophoneReadyIsBufferedAndPlayed() async throws {
        let call = try await client(); try await fixture("early-audio")
        try await call.startOrContinue()
        try await until { try await self.stats()["playbackStarts"] as? Int ?? 0 > 0 }
        try await until { call.phase == .listening }
        let current = try await stats(); XCTAssertEqual(current["sessions"] as? Int, 1)
        XCTAssertTrue(call.active)
    }

    func testRateLimitDoesNotClaimAnotherCallOrAutomaticallyRedial() async throws {
        let call = try await client(); try await fixture("limit-next-session")
        do { try await call.startOrContinue(); XCTFail("Expected rate limit") }
        catch { XCTAssertEqual(error as? VoiceError, .rateLimited) }
        XCTAssertEqual(call.phase, .failed)
        XCTAssertTrue(call.detail.contains("频繁"))
        try await Task.sleep(for: .milliseconds(350))
        let limited = try await stats()
        XCTAssertEqual(limited["sessions"] as? Int, 0)
        XCTAssertNil(limited["active"] as? String)
        try await call.startOrContinue()
        XCTAssertTrue(call.active)
    }

    func testImmediateRetryWaitsForFailedCallsOwnedCleanup() async throws {
        let call = try await client(); try await call.startOrContinue()
        try await fixture("slow-close"); try await fixture("malformed-audio")
        try await until { call.phase == .failed }
        try await call.startOrContinue()
        let snapshot = try await stats()
        XCTAssertEqual(snapshot["sessions"] as? Int, 2)
        XCTAssertEqual(snapshot["closeRequests"] as? Int, 1)
        XCTAssertTrue(call.active)
    }

    func testManualHangupFinishesLocallyBeforeSlowServerCleanup() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await call.startOrContinue()
        try await fixture("report")
        try await until { !call.documents.isEmpty }
        try await fixture("slow-close", ["ms": 2000])
        let started = Date()
        await call.end()
        let elapsed = Date().timeIntervalSince(started)
        print("Local hangup completed in \(Int(elapsed * 1000)) ms with 2000 ms server cleanup")
        XCTAssertLessThan(elapsed, 0.5)
        XCTAssertEqual(call.phase, .ended)
        XCTAssertFalse(call.active); XCTAssertFalse(audio.isRunning)
        XCTAssertTrue(call.documents.isEmpty); XCTAssertTrue(call.conversation.turns.isEmpty)
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        let waiting = try await stats()
        XCTAssertNotNil(waiting["active"] as? String, "The local UI must finish while the server still owns cleanup")
        await call.end()
        try await until { (try await self.stats())["active"] is NSNull }
        let closed = try await stats()
        XCTAssertEqual(closed["closeRequests"] as? Int, 1)
        XCTAssertEqual(call.phase, .ended)
    }

    func testCancelledImmediateRedialKeepsOldCleanupAndCanDialAgain() async throws {
        let audio = VoiceAudio(), call = try await client(audio: audio)
        try await call.startOrContinue()
        try await fixture("slow-close", ["ms": 1500])
        await call.end()
        let redial = Task { try await call.startOrContinue() }
        try await until { call.phase == .connecting }
        await call.end(); _ = try? await redial.value
        XCTAssertEqual(call.phase, .ended); XCTAssertFalse(audio.isRunning)
        let cancelled = try await stats()
        XCTAssertEqual(cancelled["sessions"] as? Int, 1)
        try await call.startOrContinue()
        XCTAssertTrue(call.active); XCTAssertTrue(audio.isRunning)
        let next = try await stats()
        XCTAssertEqual(next["sessions"] as? Int, 2)
        XCTAssertEqual(next["closeRequests"] as? Int, 1)
    }

    func testFailedHangupRetainsOwnedCleanupForNextDial() async throws {
        let store = BindingStore(service: "com.versa.vvoice.tests.\(UUID().uuidString)")
        let audio = VoiceAudio(), call = try await client(audio: audio, store: store)
        try await call.startOrContinue()
        let oldID = try XCTUnwrap(store.load()?.pendingVoiceID)
        try await fixture("fail-close")
        await call.end()
        XCTAssertEqual(call.phase, .ended); XCTAssertFalse(audio.isRunning)
        try await until { (try await self.stats())["closeRequests"] as? Int == 1 }
        XCTAssertEqual(store.load()?.pendingVoiceID, oldID)
        try await call.startOrContinue()
        XCTAssertTrue(call.active)
        let nextID = try XCTUnwrap(store.load()?.pendingVoiceID)
        XCTAssertNotEqual(nextID, oldID)
        let next = try await stats()
        XCTAssertEqual(next["sessions"] as? Int, 2)
        XCTAssertEqual(next["closeRequests"] as? Int, 2)
        XCTAssertEqual(next["active"] as? String, nextID)
    }

    func testForgettingBindingAfterHangupStillClosesOnlyRetiredCall() async throws {
        let store = BindingStore(service: "com.versa.vvoice.tests.\(UUID().uuidString)")
        let call = try await client(store: store)
        try await call.startOrContinue()
        try await fixture("slow-close", ["ms": 500])
        await call.end(); call.forget()
        XCTAssertFalse(call.bound); XCTAssertNil(store.load())
        try await until { (try await self.stats())["active"] is NSNull }
        XCTAssertFalse(call.bound); XCTAssertNil(store.load())
        let closed = try await stats()
        XCTAssertEqual(closed["closeRequests"] as? Int, 1)
        XCTAssertEqual(call.phase, .ended)
    }

}
