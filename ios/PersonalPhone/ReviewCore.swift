// Appended to Core.swift only in the isolated device review build. No screen data is exported.
extension PokiCore {
    public func voiceReviewPlan() async -> (actions: String?, digits: Int, controls: Int) {
        guard await gate.enter(waiting: 1) else { return (nil, 0, 0) }
        defer { gate.leave() }
        guard let front = computer.lastForeground, front.bundleID == VoiceKeypad.bundle,
              let screen = computer.size else { return (nil, 0, 0) }
        let refs = computer.refs
        let digits = refs.values.filter { VoiceKeypad.digits.contains($0.label ?? "") }.count
        guard let keys = VoiceKeypad.controls(computer.lastAll, front: front, screen: screen) else {
            return (nil, digits, 0)
        }
        let choices = [VoiceKeypad.clear, ["3"], ["2"], ["6"], ["×", "multiply", "乘"], ["1"], ["7"],
                       ["+", "plus", "加"], ["9"], VoiceKeypad.equals]
        var steps: [JSON] = []
        for choicesForKey in choices {
            let ids = refs.compactMap { id, key in
                guard let label = key.label, choicesForKey.contains(label), key == keys[label] else { return nil as Int? }
                return id
            }
            guard ids.count == 1, let id = ids.first else { return (nil, digits, keys.count) }
            steps.append(["tap":.number(Double(id))])
        }
        let body: JSON = ["actions":.array(steps), "intent":"Tap the Calculator keys for 326 × 17 + 9 and read the display", "full":true]
        return (body.serialized(), digits, keys.count)
    }

    public func voiceReviewImage() async -> Data? {
        guard await gate.enter(waiting: 1) else { return nil }
        defer { gate.leave() }
        guard computer.lastForeground?.bundleID == VoiceKeypad.bundle, let stamp = computer.lastPNGAt,
              let input = computer.runner.lastInputAt.value, stamp > input, now()-stamp < 2,
              let display = computer.size,
              VoiceKeypad.controls(computer.lastAll, front: Foreground(bundleID: VoiceKeypad.bundle), screen: display) != nil
        else { return nil }
        return computer.lastPNG
    }

    public func voiceReviewVerified() async -> Bool {
        guard await gate.enter(waiting: 1) else { return false }
        defer { gate.leave() }
        guard computer.lastForeground?.bundleID == VoiceKeypad.bundle, let screen = computer.size,
              let controls = VoiceKeypad.controls(computer.lastAll, front: Foreground(bundleID: VoiceKeypad.bundle), screen: screen),
              let keypadY = controls["7"]?.frame.y else { return false }
        return computer.lastAll.contains { item in
            guard !item.fromPicture, item.frame.maxY <= keypadY + 4, item.frame.maxY > 0,
                  ["StaticText", "TextField", "Other", "TextView"].contains(item.type) else { return false }
            return [item.label, item.value].compactMap { $0 }.contains { value in
                ["5551","5,551","5 551","5\u{202f}551"].contains(value.trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }
    }
}
