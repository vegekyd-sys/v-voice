import XCTest
import Foundation
import AVFoundation
import SwiftUI
import VVoiceCore
@testable import VVoice

/// Production HTTP/relay/provider adapter with a local simulated upstream.
/// No provider access, recorded microphone samples or real tool invocation.
@MainActor final class SharedDuplexFlowTests: XCTestCase {
    private var base: URL { URL(string: "http://127.0.0.1:\(ProcessInfo.processInfo.environment["VVOICE_SHARED_FIXTURE_PORT"] ?? "29847")/")! }
    private func command(_ name: String) async throws {
        var r = URLRequest(url: base.appendingPathComponent("fixture/command")); r.httpMethod = "POST"
        r.httpBody = try JSONSerialization.data(withJSONObject: ["command":name]); r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await URLSession.shared.data(for: r)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, "\(name): \(String(decoding: data, as: UTF8.self))")
    }
    private func state() async throws -> [String: Any] {
        let (data, _) = try await URLSession.shared.data(from: base.appendingPathComponent("fixture/state"))
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    private func until(_ predicate: @MainActor () async throws -> Bool, seconds: Double = 2, step: String = "") async throws {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { if try await predicate() { return }; try await Task.sleep(for: .milliseconds(30)) }
        XCTFail("Shared service/native playback state did not converge" + (step.isEmpty ? "" : " (\(step))"))
    }
    func testRetiredRelayCleanupClearsPendingIDAndRedialsWithoutAnotherClose() async throws {
        let (_, response) = try await URLSession.shared.data(from: base.appendingPathComponent("voice/"))
        let header = try XCTUnwrap((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let store = BindingStore(service: "com.versa.vvoice.cleanup-shared.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: String(header.split(separator: ";")[0])))
        let api = VoiceAPI(store: store), call = CallCoordinator(api: api)
        call.model = .seeduplex
        let commandURL = base.appendingPathComponent("fixture/command")
        addTeardownBlock {
            await call.end()
            var reset = URLRequest(url: commandURL); reset.httpMethod = "POST"
            reset.httpBody = Data("{\"command\":\"close-immediate\"}".utf8)
            _ = try? await URLSession.shared.data(for: reset)
            await MainActor.run { call.forget() }
        }
        await call.refreshOptions(); XCTAssertTrue(api.supportsFastDial)
        try await command("close-delay") // Deterministic socket-before-HTTP race, no real model/network benchmark.
        try await call.startOrContinue()
        for sample in 0..<3 {
            let previousID = try XCTUnwrap(store.load()?.pendingVoiceID)
            let before = try await state()
            let responses = (before["httpCloseStatuses"] as? [Int] ?? []).count
            await call.end()
            try await until { (try await self.state()["httpCloseStatuses"] as? [Int] ?? []).count > responses }
            // Observe actual URLSession completion before inspecting persisted cleanup state.
            try await until { store.load()?.pendingVoiceID == nil }
            let cleaned = try await state()
            XCTAssertEqual((cleaned["httpCloseStatuses"] as? [Int])?.last, 200)
            let started = Date()
            try await call.startOrContinue()
            let elapsed = Int(Date().timeIntervalSince(started) * 1000)
            let next = try await state()
            let extraCloses = (next["httpCloseRequests"] as? Int ?? 0) - (cleaned["httpCloseRequests"] as? Int ?? 0)
            print("Retired relay cleanup sample=\(sample + 1) redialConnectedMS=\(elapsed) redundantCloseRequests=\(extraCloses)")
            XCTAssertEqual(extraCloses, 0, "An acknowledged retired call must not add a cleanup request before redial")
            XCTAssertEqual(next["fastDials"] as? Int, (cleaned["fastDials"] as? Int ?? 0) + 1)
            XCTAssertEqual(next["statusRequests"] as? Int, cleaned["statusRequests"] as? Int)
            XCTAssertNotEqual(store.load()?.pendingVoiceID, previousID)
            XCTAssertTrue(call.active)
        }
        await call.end()
        try await until { store.load()?.pendingVoiceID == nil }
        try await command("close-immediate")
    }
    func testFastDialUsesProductionServiceAndStreamsWithoutHTTPPreflight() async throws {
        let (_, response) = try await URLSession.shared.data(from: base.appendingPathComponent("voice/"))
        let header = try XCTUnwrap((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let store = BindingStore(service: "com.versa.vvoice.fast-shared.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: String(header.split(separator: ";")[0])))
        let api = VoiceAPI(store: store), audio = VoiceAudio()
        let call = CallCoordinator(api: api, audio: audio); call.model = .seeduplex
        addTeardownBlock { await call.end(); await MainActor.run { call.forget() } }
        await call.refreshOptions(); XCTAssertTrue(api.supportsFastDial)
        let before = try await state()
        try await call.startOrContinue()
        XCTAssertTrue(call.active); XCTAssertTrue(audio.isRunning); XCTAssertEqual(call.nativeRuntimeVersion, 1)
        try await until { (try await self.state())["inputFrames"] as? Int ?? 0 > (before["inputFrames"] as? Int ?? 0) }
        let connected = try await state()
        XCTAssertEqual(connected["fastDials"] as? Int, (before["fastDials"] as? Int ?? 0) + 1)
        XCTAssertEqual(connected["httpSessionRequests"] as? Int, before["httpSessionRequests"] as? Int)
        XCTAssertEqual(connected["statusRequests"] as? Int, before["statusRequests"] as? Int)
        try await command("next")
        try await until { try await self.state()["playbackBusy"] as? Bool == true }
        await call.end(); XCTAssertFalse(audio.isRunning)
    }
    func testSharedProviderClearsBeforeNewPCMRejectsOldTailAndStillHangsUp() async throws {
        let (_, response) = try await URLSession.shared.data(from: base.appendingPathComponent("voice/"))
        let header = try XCTUnwrap((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let cookie = String(try XCTUnwrap(header.split(separator: ";").first))
        let store = BindingStore(service: "com.versa.vvoice.shared-duplex.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: cookie))
        let call = CallCoordinator(api: VoiceAPI(store: store)); call.sceneChanged(.active); call.model = .seeduplex
        addTeardownBlock { await call.end(); await MainActor.run { call.forget() } }
        try await call.startOrContinue(); call.toggleMute()
        XCTAssertEqual(call.nativeRuntimeVersion, 1, "Exercise production protocol negotiation, not the legacy adapter")
        try await command("old")
        try await until { try await self.state()["playbackBusy"] as? Bool == true }
        let before = try await state()["inputFrames"] as? Int ?? 0
        try await command("replace")
        try await until { try await self.state()["playbackBusy"] as? Bool == false }
        try await Task.sleep(for: .milliseconds(180))
        let gap = try await state()
        XCTAssertEqual(gap["playbackBusy"] as? Bool, false, "old playback must stop before replacement PCM exists")
        XCTAssertGreaterThan(gap["inputFrames"] as? Int ?? 0, before)
        try await command("next")
        try await until { try await self.state()["playbackBusy"] as? Bool == true }
        try await until { try await self.state()["playbackBusy"] as? Bool == false }
        try await command("farewell")
        try await until({ call.phase == .ended }, seconds: 5)
    }

    func testSameNativeInstanceUsesChangedServicePolicyAndCaptionWhileWebIsBackgrounded() async throws {
        let (_, response) = try await URLSession.shared.data(from: base.appendingPathComponent("voice/"))
        let header = try XCTUnwrap((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let cookie = String(try XCTUnwrap(header.split(separator: ";").first))
        let store = BindingStore(service: "com.versa.vvoice.runtime-update.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: cookie))
        // This test requires no WKWebView or JavaScript engine.
        let audio = VoiceAudio()
        let call = CallCoordinator(api: VoiceAPI(store: store), audio: audio)
        call.sceneChanged(.background); call.model = .seeduplex
        addTeardownBlock { await call.end(); await MainActor.run { call.forget() } }
        for version in [1,2] {
            try await command("policy-v\(version)")
            try await call.startOrContinue()
            XCTAssertEqual(call.nativeRuntimeVersion, 1)
            XCTAssertEqual(call.detail, version == 1 ? "候选策略一已接通" : "候选策略二已接通")
            let input = try XCTUnwrap(audio.onInput)
            audio.onInput = { bytes, _ in input(Data(count: bytes.count), 0) }
            try await command("old")
            try await until { audio.queuedFrames > 0 }
            let samples = (0..<480).map { Int16(0.15 * sin(Double($0) * 2 * .pi * 440 / 24000) * 32767).littleEndian }
            let voice = samples.withUnsafeBytes { Data($0) }
            for _ in 0..<8 { input(voice, 0.1) }
            XCTAssertFalse(audio.yieldedToSpeech, "Local sound alone is not a hold command")
            try await command("speech-start")
            try await Task.sleep(for: .milliseconds(100))
            XCTAssertEqual(audio.yieldedToSpeech, version == 1, "The same binary executes the changed corroboration policy")
            try await command("caption")
            try await until { call.conversation.turns.contains { $0.text == "新服务端策略的字幕，无需修改安装包。" } }
            let requests = try await state()["sessionRequests"] as? [[String: Any]]
            XCTAssertEqual(requests?.last?["nativeRuntimeVersion"] as? Int, 1)
            await call.end()
        }
        try await command("policy-v1")
    }
    func testRecognizedInterruptionDoesNotResumeOldSpeechWhileWaitingAndIgnoredSpeechStillResumes() async throws {
        let (_, response) = try await URLSession.shared.data(from: base.appendingPathComponent("voice/"))
        let header = try XCTUnwrap((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let cookie = String(try XCTUnwrap(header.split(separator: ";").first))
        let store = BindingStore(service: "com.versa.vvoice.shared-wait.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: cookie))
        let audio = VoiceAudio()
        let call = CallCoordinator(api: VoiceAPI(store: store), audio: audio)
        call.sceneChanged(.active); call.model = .seeduplex
        addTeardownBlock { await call.end(); await MainActor.run { call.forget() } }
        try await call.startOrContinue()
        let input = try XCTUnwrap(audio.onInput)
        // Discard physical input; feed only silence and deliberate synthetic
        // speech into the production capture handler. No recording/model call.
        audio.onInput = { bytes, _ in input(Data(count: bytes.count), 0) }
        let samples = (0..<480).map { Int16(0.15 * sin(Double($0) * 2 * .pi * 440 / 24000) * 32767).littleEndian }
        let voice = samples.withUnsafeBytes { Data($0) }
        try await command("old")
        try await until { audio.queuedFrames > 0 }
        // This test holds the pause rule, which older services and Apps up to build 55 use; the service under test
        // asks for the web page's softening instead (covered below), so set the rule an older service would.
        XCTAssertTrue(audio.ducksForSpeech, "The service's default rule for an assisted call is the web page's")
        audio.ducksForSpeech = false
        for attempt in 0..<2 {
            for _ in 0..<8 { input(voice, 0.1) }
            XCTAssertFalse(audio.playbackPaused)
            try await command("speech-start")
            try await until { audio.playbackPaused }
            try await command("speech-complete")
            let retained = audio.queuedFrames
            for _ in 0..<32 {
                try await Task.sleep(for: .milliseconds(100))
                XCTAssertTrue(audio.playbackPaused, "Old speech must not resume at 1.8 seconds")
                XCTAssertEqual(audio.queuedFrames, retained)
            }
            XCTAssertTrue(audio.isRunning)
            if attempt == 0 {
                try await command("ignored")
                try await until { !audio.playbackPaused }
                XCTAssertGreaterThan(audio.queuedFrames, 0, "Ignored speech retains the old queue")
                try await Task.sleep(for: .milliseconds(600))
            }
        }
        try await command("replace")
        try await until { audio.queuedFrames == 0 }
        try await command("next")
        try await until { audio.queuedFrames > 0 && !audio.playbackPaused }
        try await until { audio.queuedFrames == 0 }
        try await command("farewell")
        try await until({ call.phase == .ended }, seconds: 5)
    }
    func testRecognizedInterruptionSoftensOldSpeechAsTheWebPageDoesAndIgnoredSpeechRestoresIt() async throws {
        let (_, response) = try await URLSession.shared.data(from: base.appendingPathComponent("voice/"))
        let header = try XCTUnwrap((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let cookie = String(try XCTUnwrap(header.split(separator: ";").first))
        let store = BindingStore(service: "com.versa.vvoice.shared-duck.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: cookie))
        let audio = VoiceAudio()
        let call = CallCoordinator(api: VoiceAPI(store: store), audio: audio)
        call.sceneChanged(.active); call.model = .seeduplex
        addTeardownBlock { await call.end(); await MainActor.run { call.forget() } }
        try await call.startOrContinue()
        let input = try XCTUnwrap(audio.onInput)
        audio.onInput = { bytes, _ in input(Data(count: bytes.count), 0) }
        let samples = (0..<480).map { Int16(0.15 * sin(Double($0) * 2 * .pi * 440 / 24000) * 32767).littleEndian }
        let voice = samples.withUnsafeBytes { Data($0) }
        try await command("old")
        try await until({ audio.queuedFrames > 0 }, step: "duck step 1")
        XCTAssertTrue(audio.ducksForSpeech)
        for _ in 0..<8 { input(voice, 0.1) }
        XCTAssertFalse(audio.yieldedToSpeech, "Local sound alone is not a hold command")
        try await command("speech-start")
        try await until({ audio.playbackDucked }, step: "duck step 2")
        // Softened, not stopped: V goes on at a quarter of its volume and nothing is dropped.
        XCTAssertFalse(audio.playbackPaused); XCTAssertTrue(audio.isRunning)
        // The player's render position keeps moving (a queued tone is one buffer, so its count only drops at its end).
        let softened = try XCTUnwrap(audio.playbackSampleTime)
        try await until({ (audio.playbackSampleTime ?? 0) > softened + 4800 || audio.queuedFrames == 0 }, step: "duck step 3")
        try await command("ignored")
        try await until({ !audio.yieldedToSpeech }, step: "duck step 4")
        XCTAssertFalse(audio.playbackDucked, "Speech that was not for V gives V its full voice back")
        try await Task.sleep(for: .milliseconds(600)) // the local gate reopens after a quiet stretch
        try await command("old")
        try await until({ audio.queuedFrames > 0 }, step: "duck step 5")
        for _ in 0..<8 { input(voice, 0.1) }
        try await command("speech-start")
        try await until({ audio.playbackDucked }, step: "duck step 6")
        try await command("speech-complete")
        try await command("replace")
        try await until({ audio.queuedFrames == 0 }, step: "duck step 7")
        try await command("next")
        try await until({ audio.queuedFrames > 0 && !audio.yieldedToSpeech }, step: "duck step 8")
        try await until({ audio.queuedFrames == 0 }, step: "duck step 9")
        try await command("farewell")
        try await until({ call.phase == .ended }, seconds: 5, step: "duck end")
    }

}
