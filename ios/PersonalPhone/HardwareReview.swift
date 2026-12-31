#if VOICE_PHONE_REVIEW
import Foundation
import UIKit
import PokiCore
import SwiftUI
import Vision

struct HardwareReviewPanel: View {
    @Environment(AppModel.self) private var model
    @State private var finished = false
    @State private var stopped = false
    var body: some View {
        List {
            Section("仅在本机运行") {
                Text("计算器按键测试").font(.headline)
                Text("打开系统计算器，输入 326 × 17 + 9，检查屏幕是否显示 5,551。")
                Text("本次不联网调用模型，不连接 V，也不需要登录。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if model.passcodeConfirmationPending {
                Section("等待本人确认") {
                    Button("继续授权") { model.continueAfterPasscodeHeadsUp() }
                    Button("取消", role: .cancel) { model.cancelPasscodeHeadsUp() }
                }
            }
            Section {
                if finished || stopped {
                    Text(stopped ? "测试已停止" : "本次测试已结束")
                } else {
                    Button("停止测试", role: .destructive) {
                        stopped = true
                        HardwareReview.shared.end()
                    }
                }
            }
        }
        .navigationTitle("V Voice")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled && !stopped else { return }
            await HardwareReview.shared.run()
            finished = true
        }
    }
}

// In the local developer build only. The review accepts no content, coordinates, URL,
// credential or destination from the launching process. Does not start the public relay.
@MainActor
final class HardwareReview {
    static var mode: String? {
        guard PhoneRuntime.endpoint == nil, PersonalVAuthorization.configuredKey == nil,
              let name = ProcessInfo.processInfo.environment["VOICE_CALCULATOR_REVIEW"],
              ["standard", "groups"].contains(name) else { return nil }
        return name
    }
    static let shared = HardwareReview()
    private(set) var active = false
    private var metrics = [String: Int]()
    private var bg: UIBackgroundTaskIdentifier = .invalid

    private func recordFailure(_ result: PokiCore.ToolAnswer) {
        let message = result.text.lowercased()
        let hints = ["not_sent", "not installed", "app list", "approval_required", "timeout", "timed out",
                     "look before", "locked", "not available", "target", "runner", "permission", "cancel",
                     "stopped", "not found", "turn on", "unknown", "failed", "rejected", "unavailable",
                     "could not be confirmed", "target changed", "delivery", "refused", "error", "invalid"]
        for (i, text) in hints.enumerated() where message.contains(text) { metrics["hint\(i)"] = 1 }
        metrics["waitingForOwner"] = result.waitingForOwner ? 1 : 0
        metrics["isError"] = result.isError ? 1 : 0
    }

    func write(_ phase: String) {
        let report: [String: Any] = ["phase": phase, "mode": Self.mode ?? "-", "counts": metrics,
                                     "build": Bundle.main.infoDictionary?["CFBundleVersion"] ?? "-"]
        guard let bytes = try? JSONSerialization.data(withJSONObject: report) else { return }
        try? bytes.write(to: URL.cachesDirectory.appendingPathComponent("voice-calculator-check.json"),
                         options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func run() async {
        guard let mode = Self.mode, !active, metrics.isEmpty else { return }
        metrics["start"] = Int(Date().timeIntervalSince1970)
        write("starting")
        let owner = PhoneRuntime.shared
        let app = owner.app
        await app.identity.waitUntilLoaded()
        guard app.computerPrepared, app.activeRelay == nil, !app.sessionOn, !app.sessionStarting,
              app.approvalMode == .confirm, app.classifierLevel == .everything else { write("unavailable"); return }
        guard app.capabilities.canAttemptAutomation else { write("mount-needed"); return }
        guard UIApplication.shared.applicationState == .active else { write("foreground-needed"); return }
        active = true
        bg = UIApplication.shared.beginBackgroundTask(withName: "Calculator verification") {
            Task { @MainActor in HardwareReview.shared.end() }
        }
        defer { end() }
        let start = ProcessInfo.processInfo.systemUptime
        func duration(_ t: Double) -> Int { Int((ProcessInfo.processInfo.systemUptime - t) * 1000) }
        app.becameActive()
        if !app.sessionOn { app.startSession() }
        guard app.sessionOn, app.activeRelay == nil else { write("session-unavailable"); return }
        let installed = KnownApps.installedLaunchID("com.apple.calculator", isInstalled: { AppIconStore.installedOnPhone($0) == true })
        metrics["installed"] = installed == "com.apple.calculator" ? 1 : 0
        write("launch")
        let open = await app.runTool("do", arguments: #"{"actions":[{"launch":"com.apple.calculator"}],"intent":"Open Calculator for the owner’s local timing check","full":true}"#)
        metrics["launchMs"] = duration(start)
        guard active, !open.isError, !open.waitingForOwner else {
            recordFailure(open)
            write(open.manualUnlockRequired || open.automationAuthorizationDeclined ? "authorization-needed" : "launch-failed")
            return
        }
        var plan = await app.voiceReviewPlan()
        if plan.actions == nil && active {
            let read = await app.runTool("look", arguments: #"{"full":true}"#)
            guard !read.isError else { write("look-failed"); return }
            plan = await app.voiceReviewPlan()
        }
        metrics["digits"] = plan.digits
        metrics["controls"] = plan.controls
        guard let body = plan.actions, active else { write("no-verified-keypad"); return }
        write("keys")
        let t = ProcessInfo.processInfo.systemUptime
        let timings = VoiceReviewTiming()
        let result = await VoiceKeypad.$timing.withValue({ [timings] count, checks, input in
            timings.add(count, checks, input)
        }) {
            await VoiceKeypad.$enabled.withValue(mode == "groups") {
                await app.runTool("do", arguments: body)
            }
        }
        metrics["keysAndReadMs"] = duration(t)
        metrics.merge(timings.read()) { _, value in value }
        metrics["elapsedMs"] = duration(start)
        guard active, !result.isError, !result.waitingForOwner else {
            recordFailure(result)
            write("keys-stopped")
            return
        }
        if await app.voiceReviewVerified() {
            metrics["axProof"] = 1
        } else {
            guard let data = await app.voiceReviewImage(), Self.provesResult(data) else {
                write("result-unconfirmed")
                return
            }
            metrics["ocrProof"] = 1
        }
        guard mode != "groups" || metrics["dispatched"] == 10 else { write("standard-fallback"); return }
        write("verified")
    }

    // The system Calculator often exposes no text for its display. Inspect a fresh
    // in-memory crop above the keypad only. Never export the screen or OCR output.
    private static func provesResult(_ data: Data) -> Bool {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.regionOfInterest = CGRect(x: 0.04, y: 0.55, width: 0.94, height: 0.34)
        do { try VNImageRequestHandler(data: data).perform([request]) } catch { return false }
        return request.results?.contains(where: { observation in
            guard observation.boundingBox.height >= 0.026, let candidate = observation.topCandidates(1).first,
                  candidate.confidence > 0.6 else { return false }
            return ["5551", "5,551", "5 551", "5\u{202f}551"].contains(candidate.string)
        }) == true
    }

    func end() {
        guard active else { return }
        active = false
        PhoneRuntime.shared.stop()
        if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
    }
}

private final class VoiceReviewTiming: @unchecked Sendable {
    private let lock = NSLock()
    private var counters = [String: Int]()
    func add(_ count: Int, _ checks: Int, _ input: Int) {
        lock.lock()
        defer { lock.unlock() }
        counters["groups", default: 0] += 1
        counters["dispatched", default: 0] += count
        counters["checksMs", default: 0] += checks
        counters["dispatchMs", default: 0] += input
    }
    func read() -> [String: Int] {
        lock.lock()
        defer { lock.unlock() }
        return counters
    }
}
#endif
