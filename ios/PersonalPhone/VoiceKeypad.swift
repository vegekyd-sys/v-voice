// Compiled into PokiCore in a private Voice build only. No MCP parameter can enable it.
import Foundation

public enum VoiceKeypad {
    @TaskLocal public static var enabled = false
    @TaskLocal public static var timing: (@Sendable (Int, Int, Int) -> Void)?
    static let bundle = "com.apple.calculator"
    static let digits = Set((0...9).map(String.init))
    static let clear: Set<String> = ["AC", "C", "Clear", "All Clear", "全部清除", "清除"]
    static let equals: Set<String> = ["=", "equals", "Equals", "等于"]
    static let labels = digits.union(clear).union(equals).union([
        "+", "−", "-", "×", "÷", ".", "plus", "minus", "multiply", "divide", "decimal",
        "加", "减", "乘", "除", "小数点"
    ])
    static let limit = 4
    static func groupSize(left: Int) -> Int { left == limit + 1 ? limit - 1 : min(left, limit) }

    static func controls(_ elements: [Element], front: Foreground, screen: ScreenSize) -> [String: Element]? {
        guard front.bundleID == bundle, front.pokiPane == nil,
              screen.width > 0, screen.width < screen.height, screen.width < 600 else { return nil }
        var result = [String: Element]()
        let forbidden: Set<String> = ["Alert", "Sheet", "Keyboard", "SecureTextField", "Popover", "Menu", "Dialog"]
        for element in elements {
            guard !forbidden.contains(element.type) else { return nil }
            guard let label = element.label, labels.contains(label),
                  ["Button","Key"].contains(element.type) else { continue }
            let f = element.frame
            guard !element.fromPicture, element.enabled, result[label] == nil,
                  f.width >= 24, f.height >= 24, f.x >= 0, f.maxX <= screen.width,
                  f.y > screen.height * 0.2, f.maxY <= screen.height else { return nil }
            result[label] = element
        }
        guard digits.isSubset(of: Set(result.keys)) else { return nil }
        // Reject any other button over a key. Never select a keyboard, a secure pad or screen coordinates.
        for key in result.values {
            guard elements.allSatisfy({ item in
                item == key || !["Button","Key","Link","Switch","TextField"].contains(item.type)
                    || !item.frame.contains(key.frame.centre)
            }) else { return nil }
        }
        return result
    }

    static func plan(_ actions: [JSON], refs: [Int: Element], controls: [String: Element]) -> [Element]? {
        guard (2...24).contains(actions.count) else { return nil }
        var keys: [Element] = []
        for (index, action) in actions.enumerated() {
            guard action.object?.count == 1, let tap = action["tap"],
                  let id = tap.int ?? (tap.object?.count == 1 ? tap["ref"]?.int : nil),
                  let key = refs[id], let label = key.label, key == controls[label],
                  !clear.contains(label) || index == 0, !equals.contains(label) || index == actions.count - 1
            else { return nil }
            keys.append(key)
        }
        return keys
    }

    // InProcessWDA preserves the initial delay before each pointerDown. All fingers lift
    // before another starts. At most four keys (345 ms) are outstanding in one XCTest event.
    static func pointers(_ keys: ArraySlice<Element>) -> JSON {
        precondition((1...limit).contains(keys.count))
        let sources: [JSON] = keys.enumerated().map { offset, key in
            let p = key.frame.centre
            return ["type":"pointer", "id":.string("key\(offset)"), "parameters":["pointerType":"touch"],
                    "actions":[["type":"pointerMove", "duration":.number(Double(offset * 100)),
                                "x":.number(p.x), "y":.number(p.y)],
                               ["type":"pointerDown", "button":0],
                               ["type":"pause", "duration":45],
                               ["type":"pointerUp", "button":0]]]
        }
        return ["actions":.array(sources)]
    }
}

extension Computer {
    func voiceKeypadRun(_ actions: [JSON], until: Double, onActionSucceeded: PokiCore.ActionSucceeded?) async
        -> (did: [String], error: String?, lastKind: String?, replayedSkills: [String],
            beforeLastChange: [Element]?, firstEffectiveActionUptime: Double?)? {
        guard VoiceKeypad.enabled, runner.transport is DirectAutomationTransport,
              config.rules.enabled,
              !config.rules.guardedApps.contains(VoiceKeypad.bundle),
              !config.rules.messagingApps.contains(VoiceKeypad.bundle),
              let front = lastForeground, let screen = size, let stamp = lastTreeAt, now()-stamp < 20,
              let controls = VoiceKeypad.controls(lastAll, front: front, screen: screen),
              let keys = VoiceKeypad.plan(actions, refs: refs, controls: controls) else { return nil }
        var sent = [String]()
        var first: Double?
        func stopped(_ why: String) -> ([String], String?, String?, [String], [Element]?, Double?) {
            let line = "Key sequence stopped. \(why) Read the current screen. Do not replay the sequence."
            failureLog.value = line
            return (sent, line, sent.isEmpty ? nil : "tap", [], nil, first)
        }
        func check() async -> (all: [Element], foreground: Foreground)? {
            guard !PhoneOperationCancellation.stopped, until - now() > 1.2,
                  let tree = try? await runner.tree(timeout: min(0.8, config.readTimeout), format: config.treeFormat,
                                                   countsAsMiss: false, appAfterSource: true),
                  tree.screenSize == nil || tree.screenSize == screen,
                  let fresh = VoiceKeypad.controls(tree.elements, front: tree.foreground, screen: screen)
            else { return nil }
            for key in keys.dropFirst(sent.count) {
                guard let label = key.label, let current = fresh[label], key.frame == current.frame,
                      key.type == current.type, key.identifier == current.identifier else { return nil }
            }
            return (tree.elements, tree.foreground)
        }
        while sent.count < keys.count {
            let start = now()
            let range = sent.count..<(sent.count + VoiceKeypad.groupSize(left: keys.count-sent.count))
            // Bracket a still image with two fresh control trees. Re-run the normal
            // target and sensitivity checks for every key, including the first.
            guard let a = await check(),
                  (await pictureHeldStill(notBefore: start, deadline: min(until-1, now()+0.8))).still,
                  let b = await check(), a.all == b.all, a.foreground == b.foreground else {
                return stopped("The foreground, picture or controls could not be confirmed. No new group was sent.")
            }
            for i in range {
                guard let raw = try? point(actions[i]["tap"]),
                      let safe = try? avoidDynamicIsland(raw, within: keys[i].frame), keys[i].frame.contains(safe.point),
                      await voiceKeySafe(actions[i], fresh: b, until: until) else {
                    return stopped("Target changed or needs approval. No new group was sent.")
                }
            }
            guard !Task.isCancelled, !PhoneOperationCancellation.stopped, until-now() > 1.2 else {
                return stopped("Cancelled or out of time. No new group was sent.")
            }
            let began = now()
            do {
                _ = try await runner.input("/actions", VoiceKeypad.pointers(keys[range]), timeout: min(3, until-began))
            } catch {
                let delivery = (error as? RunnerError)?.delivery ?? .unknown
                return stopped("Group \(range.lowerBound+1)-\(range.upperBound) delivery: \(delivery.rawValue).")
            }
            let ended = now()
            if first == nil { first = ended }
            VoiceKeypad.timing?(range.count, Int((began-start)*1000), Int((ended-began)*1000))
            for i in range {
                sent.append("tap \(describe(actions[i])) (sent)")
                if let item = recordable(actions[i]) { trace.append(item) }
                if !PhoneOperationCancellation.stopped { await onActionSucceeded?(i, nil, nil) }
            }
        }
        // Return to the normal post-action screen read. A transport acknowledgement alone
        // cannot prove that the expression or the final result is correct.
        return (sent, nil, "tap", [], nil, first)
    }
}
