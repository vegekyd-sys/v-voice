#if DEBUG && targetEnvironment(simulator) && PHONE_TRIP_TEST
import Foundation
import PokiCore
import UIKit

/// Synthetic signed handoff used only in a separately generated, unprovisioned simulator
/// project. No action, label, destination, or answer can be supplied by the requester.
@MainActor
enum TripRead {
    private static let fixture = "test.vvoice.local.chat"
    private static let queue = DispatchQueue(label: "voice.standby.trip-fixture")

    static var enabled: Bool {
        let env = ProcessInfo.processInfo.environment
        return OfflineProbe.standby != nil &&
            env["SIMULATOR_DEVICE_NAME"]?.hasPrefix("VoiceOne-Background-") == true &&
            env["SIMULATOR_UDID"] == env["VVOICE_TRIP_SIM"] &&
            env["VVOICE_TRIP_SIM"] != nil
    }

    private static func front() async -> String {
        await withCheckedContinuation { c in
            queue.async {
                c.resume(returning: PKInProcess.shared().frontApp()["bundleId"] as? String ?? "")
            }
        }
    }

    private static func allowed(_ model: AppModel) async -> Bool {
        guard enabled, !Task.isCancelled, UIApplication.shared.applicationState == .background,
              PhoneRuntime.permitted(model), model.sessionOn, PhoneStandby.shared.isPlaying else { return false }
        return await front() == fixture
    }

    static func run(_ model: AppModel) async -> (text: String, success: Bool?) {
        func fail(_ stage: String) -> (String, Bool?) { ("result: not done: simulator " + stage, false) }
        guard enabled, UIApplication.shared.applicationState == .background,
              PhoneRuntime.permitted(model), model.sessionOn else { return fail("gates") }
        // Check this before even calling frontApp(). A saved iOS 27 boot allowance
        // alone cannot establish that this launch can inspect an app in background.
        guard model.voiceHasPreparedAutomation else { return fail("missing foreground preparation") }
        guard InProcessWDA.gate.withLock({ $0.startedThisBoot && !$0.inFront && !$0.declined }),
              await allowed(model) else { return fail("initial authorization") }
        var denied = false
        model.onProbeApproval = { [weak model] item in denied = true; model?.resolve(item, approved: false) }
        defer { model.onProbeApproval = nil }
        var error = "unknown"
        func tool(_ ref: Int? = nil) async -> String? {
            guard !denied, await allowed(model) else { error = "not ready"; return nil }
            let arguments = ref.map { #"{"intent":"Inspect the disposable itinerary fixture","actions":[{"tap":\#($0)}],"full":true}"# } ?? #"{"full":true}"#
            let answer = await model.runTool(ref == nil ? "look" : "do", arguments: arguments, expectedApps: [fixture])
            guard !denied, !answer.waitingForOwner, !answer.automationAuthorizationDeclined,
                  !answer.manualUnlockRequired else { error = "owner decision"; return nil }
            guard !answer.isError else { error = "tool failed"; return nil }
            guard answer.readApp == fixture, await allowed(model) else {
                error = "foreground changed"
                return nil
            }
            return answer.text
        }
        // Read just-in-time accessibility references. Never use coordinates or repeat a tap.
        for label in ["查看行程", "上海至成都"] {
            guard let tree = await tool() else { return fail("read-" + error) }
            let refs = tree.split(separator: "\n").compactMap { line -> Int? in
                let row = line.trimmingCharacters(in: .whitespaces)
                guard row.contains(" Button \"\(label)\" ["), !row.contains("(disabled)"),
                      let ref = row.drop(while: { $0 == "+" || $0 == "~" }).split(separator: " ").first else { return nil }
                return Int(ref)
            }
            guard refs.count == 1, let ref = refs.first, ref > 0 else { return fail("button") }
            guard await tool(ref) != nil else { return fail("tap-" + error) }
        }
        guard let final = await tool(),
              let match = final.range(of: #"Gate-[0-9]{5}"#, options: .regularExpression)
        else { return fail("readback") }
        return ("result: done: Itinerary\nanswer (field): " + String(final[match]), true)
    }
}
#endif
