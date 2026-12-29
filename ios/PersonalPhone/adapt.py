"""Adapt only the scratch copy of the pinned fork. Fail on a changed seam."""
from pathlib import Path
import os

root = Path('native/ios-app/Poki')

def replace(file, before, after):
    path = root / file
    text = path.read_text()
    if text.count(before) != 1:
        raise ValueError((file, before))
    path.write_text(text.replace(before, after))

def body(file, signature, code):
    text = (root / file).read_text()
    start = text.index(signature + ' {') + len(signature) + 2
    end = text.index('\n    }', start)
    replace(file, signature + ' {' + text[start:end], signature + ' {\n        ' + code)

app = 'App/AppModel.swift'
# The Voice process owns audio, location, app lifetime, shortcuts and live activities.
# Do not restore Poki's broad lifetime, pairing, history, or location holds. Only the
# private host can acquire this one output-only, mixable loop. Reuse upstream recovery.
replace('Runtime/KeepAlive.swift', 'func start() throws {', '''func start() throws {}
    func startForPersonalVoice() throws {''')
body('Runtime/BackgroundKeeper.swift', 'func start()', 'return')
body('Activity/ActivityController.swift', 'func start(deviceName: String, fromIntent: Bool = false)', 'return')
body(app, 'private func exitAfterStop()', 'return')
body(app, 'private func relaunchForFreshSession()', 'return')
body(app, 'private func unlockForLocalTask(timeout: Double, forFastVoice: Bool = false) async -> AutoUnlockOutcome', 'return .skipped')
# App 0.5.7 injects the notification requester. Keep both seams explicit and fail
# if the initializer contract changes again. The Voice host owns all notification prompts.
if 'requestNoticePermission: @escaping @MainActor () -> Void = ApprovalNotice.requestPermission' in (root / app).read_text():
    replace(app, 'startSessionServices()\n        requestNoticePermission()',
            'startSessionServices()\n        // Voice owns notification authorization.')
else:
    replace(app, 'ApprovalNotice.requestPermission()', '// Voice owns notification authorization.')
replace('Chat/ChatGPTLogin.swift',
        'Text("Use your ChatGPT subscription for text chat and live voice. Your sign-in stays in this iPhone’s Keychain.")',
        'Text("此登录仅供手机任务使用。凭据保存在这台 iPhone 的钥匙串中，不改变 V Voice 的通话账号或模型。")')
replace('Chat/ChatGPTLogin.swift', 'Text("Enter this code on the ChatGPT page to sign in for text chat and live voice.")',
        'Text("请只在 ChatGPT 的登录页面输入设备码，用于授权手机任务。")')
replace(app, 'localListener?.start(name: deviceName)', '// No LAN control endpoint.')
replace(app, 'if wantsOn, !sessionOn, pairingPath != nil, diskImage.hasFiles { startSession(reconnectLocal: false) }',
        '// The host checks its own owner grant before starting.')
start = 'func startSession(reconnectLocal: Bool = true) {'
replace(app, start, start + '\n        guard PhoneRuntime.permitted(self) else { return }')
if 'if wantsOn, !sessionOn { startSession(reconnectLocal: false) }' in (root / app).read_text():
    replace(app, 'if wantsOn, !sessionOn { startSession(reconnectLocal: false) }', '// Ignore wantsOn. Only the host may restore the signed owner session.')
replace('Runtime/InProcessWDA.swift', 'UserDefaults.standard.string(forKey: "automationPath").flatMap(AutomationPath.init(rawValue:)) ?? .inProcess', '.inProcess')
# Only the active, explicitly authorized host session holds standby, even if the engine
# itself stops the session. Reuse its existing idle check, no extra background timers.
on = 'private(set) var sessionOn = false'
history = ' { didSet { historyTaskChanged() } }'
if on + history in (root / app).read_text():
    replace(app, on + history, on + ' { didSet { historyTaskChanged(); PhoneRuntime.sessionChanged(self) } }')
else:
    replace(app, on + '\n', on + ' { didSet { PhoneRuntime.sessionChanged(self) } }\n')
replace(app, 'func checkIdle(now: Date = Date()) {',
        'func checkIdle(now: Date = Date()) {\n        PhoneRuntime.checkStandby(self)')
replace('Sessions/AskPoki.swift', 'guard ModelKeys.hasUsableKey || ModelKeys.selectedProvider',
        'guard PhoneRuntime.hasModel || ModelKeys.selectedProvider')
# RustLauncher.start frees the previous handle. Both stop() and the supervisor's
# asynchronous exit emit idle, sometimes *after* the replacement emitted running.
# Validate ownership on MainActor at delivery, not just when the callback fires.
launcher_source = (root / app).read_text()
if launcher_source.count('launcher.stop()') != 5 or launcher_source.count('launcher.start(') != 1:
    raise ValueError("Review Poki launcher lifecycle before updating the engine")
(root / app).write_text(launcher_source.replace('launcher.stop()', 'stopVoiceLauncher()'))
field = 'private let launcher: RunnerLauncher'
replace(app, field, field + """
    @ObservationIgnored private var voiceLauncherID: UUID?

    private func stopVoiceLauncher() {
        voiceLauncherID = nil
        launcher.stop()
    }

    private func startVoiceLauncher(_ config: LauncherConfig) throws {
        let id = UUID()
        voiceLauncherID = id
        do {
            try launcher.start(config: config) { [weak self] status in
                Task { @MainActor in
                    guard let self, self.voiceLauncherID == id else { return }
                    self.runnerChanged(status)
                }
            }
        } catch {
            voiceLauncherID = nil
            throw error
        }
    }""")
replace(app, 'try launcher.start(config: config) { [weak self] status in Task { @MainActor in self?.runnerChanged(status) } }',
        'try startVoiceLauncher(config)')
# The unbound Debug simulator uses Xcode's developer services. Only substitute
# its DDI file marker. Exercise the same real Rust start/stop callbacks as iOS.
if os.getenv("PHONE_STANDBY_TAP_TEST") == "1":
    replace(app, 'launcherConfig = computerPrepared ? .mountedOnly(marker: Self.ddiMarker) :', """
        #if DEBUG && targetEnvironment(simulator) && PHONE_TRIP_TEST
        let marker = TripRead.enabled ? (Bundle.main.executableURL?.path ?? "") : Self.ddiMarker
        #else
        let marker = Self.ddiMarker
        #endif
        launcherConfig = computerPrepared ? .mountedOnly(marker: marker) :""".lstrip())
if 'let computerPrepared: Bool' in (root / app).read_text():
    # The boot allowance survives a launch on iOS 27. The automation client and
    # its first successful snapshot belong to this process. Do not persist them.
    revision = 'private var automationRevision: UInt64 = 0'
    replace(app, revision, revision + '\n    var voiceHasPreparedAutomation: Bool { automationRevision > 0 }')
    # A dismissed or unanswered system request must not be retried on relaunch.
    result = r'self.inProcessSession = ok ? .open : passcodeMissed ? .passcodeMissed : .failed(code: "\(result["code"] ?? "unknown")", detail: detail)'
    replace(app, result, result + """
                if !ok, passcodeMissed {
                    PhoneRuntime.systemDeclined(self)
                }""")
# The transport gives calls 60s. A 57s timer can arrive late on a backgrounded phone.
# Use the existing working/check protocol with slack. Jobs, signatures and calls are unchanged.
replace('Sessions/AskPoki.swift', 'Task.sleep(for: .seconds(seconds)); once.resume(nil)',
        'Task.sleep(for: .seconds(min(seconds, 20))); once.resume(nil)')
# A signed task still needs the existing relay identity and local permission. Never downgrade to unsigned.
replace('Sessions/AskPoki.swift', 'let store = SessionStore.shared', '''guard PersonalVAuthorization.accept(args["personalV"], session: session, task: task,
                    key: PersonalVAuthorization.taskKey) != nil else {
            return PokiCore.ToolAnswer(text: "error: signed owner task required", jpeg: nil, isError: true)
        }
        #if targetEnvironment(simulator)
        if OfflineProbe.enabled { return await OfflineProbe.fixture(task) }
        #endif
        let store = SessionStore.shared''')
marker = '// A session Poki never saw begin'
replace('../../ios/PokiCore/Sources/PokiCore/Core.swift', marker, '''if name == "ask_poki", !sessions.value.contains(session ?? "") {
                return (rpcError(id, -32001, "Please start a new session."), nil)
            }
            ''' + marker)
with (root / app).open('a') as out:
    out.write('''
extension AppModel {
    var handoffDecisionPending: Bool {
        !approvals.isEmpty || !checking.isEmpty || handoffText != nil || core.hasPendingDecision
    }
}
''')
# The device process must not offer other remote clients a way to add themselves.
body(app, 'func askToConnect(client: String, callback: String, connector: String) async -> Bool', 'return false')
replace('Loopback/LoopbackMonitor.swift', 'await Poki.probe(', 'await PhoneEngine.probe(')
replace('Loopback/LoopbackTunnel.swift', 'manager.localizedDescription = "Poki local connection"', 'manager.localizedDescription = "V Voice 本机连接"')
entry = root.parent / 'Shared/PokiEntry.swift'
entry.write_text(entry.read_text().split('struct TalkHereIntent:')[0].rstrip()+'\n')
body(app, 'private func turnApprovalsOff()', 'return')

# 0.5.7 adds a separate screen history service with five global App Intents.
# Do not let an engine update add a recording surface to Voice.
history = 'History/LocalHistory.swift'
if (root / history).exists():
    body(history, 'func start(model: AppModel, waitForShortcut: Bool = false)', 'unavailable = true')
    body(history, 'func receive(_ image: IntentFile?, text: String? = nil, source: String?, after: String? = nil) async throws -> Bool', 'return false')
    file = (root / history).read_text()
    start = file.index('struct StartSensesIntent: AppIntent')
    end = file.index('struct LocalHistorySection: View', start)
    if file[start:end].count(': AppIntent {') != 5:
        raise ValueError('Inspect the new screen history actions')
    replace(history, file[start:end], '')

# Use the normal per-target policy on an already verified fresh read. This saves
# duplicate AX reads without changing the approval scan ahead of Computer.run.
core_dir = '../../ios/PokiCore/Sources/PokiCore/'
# When Voice returns to the foreground, skip only the wait for the next
# reconnect. Never interrupt a socket, replay a request or turn on a session.
relay = core_dir + 'Relay.swift'
replace(relay, 'private var loop: Task<Void, Never>?',
        '''private var loop: Task<Void, Never>?
    let voiceRetry = LockedBox<Task<Void, Never>?>(nil)''')
replace(relay, 'await sleep(seconds: delay * Double.random(in: 0.7...1.3))',
        '''let pause = Task<Void, Never> {
                    try? await Task.sleep(for: .seconds(delay * Double.random(in: 0.7...1.3)))
                }
                self.voiceRetry.value = pause
                await withTaskCancellationHandler {
                    await pause.value
                } onCancel: { pause.cancel() }
                self.voiceRetry.value = nil''')
with (root / core_dir / 'Core.swift').open('a') as out:
    out.write('''
extension PokiCore {
    public func resumeVoiceRelay() { relay?.voiceRetry.value?.cancel() }
}
''')
for filename, actor in [('Runtime/LiveCore.swift', 'LiveCore'), (app, 'AppModel')]:
    with (root / filename).open('a') as out:
        out.write(f'''
extension {actor} {{
    func resumeVoiceRelay() {{ core.resumeVoiceRelay() }}
}}
''')
# The adaptive tree size is best effort. Under load its settings request could
# use another 2.5s before an already time-bounded screen read even began.
runner = core_dir + 'Runner.swift'
replace(runner, 'func useLimits(_ wanted: SnapshotLimits) async {',
        'func useLimits(_ wanted: SnapshotLimits, requestTimeout: Double = 2) async {')
replace(runner, '"snapshotMaxChildren": .number(Double(wanted.children))]], timeout: 2, countsAsMiss: false)',
        '"snapshotMaxChildren": .number(Double(wanted.children))]], timeout: requestTimeout, countsAsMiss: false)')
replace(core_dir + 'Screen.swift', 'if wanted != limits.value { await useLimits(wanted) }',
        '''if wanted != limits.value {
            // Leave room for the tree and the two 500 ms transport receipt margins.
            // Initial session setup, input deadlines and all safety checks are unchanged.
            let budget = callEnds.map { min(2, max(0.2, $0 - now() - timeout - 1)) } ?? 2
            await useLimits(wanted, requestTimeout: budget)
        }''')
computer = core_dir + 'Computer.swift'
original = (root / computer).read_text()
empty = '[]' if 'approved: Set<String>, until:' in original else 'nil'
replace(computer, 'moved: movedBefore, approved: approved, skipStillWait: canStreamContinue,',
        'moved: movedBefore, approved: approved, voiceEligible: local && sensitive == nil, skipStillWait: canStreamContinue,')
replace(computer, '= [:], skipStillWait: Bool = false, fastVoiceDirect: Bool = false, typingOrigin:',
        '= [:], voiceEligible: Bool = false, skipStillWait: Bool = false, fastVoiceDirect: Bool = false, typingOrigin:')
anchor = 'var moved = moved\n        let firstConfirmedInputUptime'
replace(computer, anchor, '''if voiceEligible, selectedPane == nil, !moved, !fastVoiceDirect, !skipStillWait, offset == 0, approved.isEmpty,
           let result = await voiceKeypadRun(actions, until: until - config.readTimeout - 0.5, onActionSucceeded: onActionSucceeded) {
            return result
        }
        ''' + anchor)
replace(computer, 'until: Double) async -> (problem: String?, backTarget: BackTarget?, fresh: [Element]?)',
        'until: Double, confirmed: (all: [Element], foreground: Foreground)? = nil) async -> (problem: String?, backTarget: BackTarget?, fresh: [Element]?)')
anchor = 'let elements: (all: [Element], foreground: Foreground)?\n        if let changed {'
replace(computer, anchor, anchor.replace('if let changed {','if let confirmed { elements = confirmed } else if let changed {'))
with (root / computer).open('a') as out:
    out.write('''
extension Computer {
    func voiceKeySafe(_ action: JSON, fresh: (all: [Element], foreground: Foreground), until: Double) async -> Bool {
        let check = await pressNow(action, after: nil, before: nil, approved: ''' + empty + ''', until: until, confirmed: fresh)
        return check.problem == nil && check.fresh != nil
    }
}
''')
(root / core_dir / 'VoiceKeypad.swift').write_text(Path('PersonalPhone/VoiceKeypad.swift').read_text())
replace('Sessions/AskPoki.swift', 'let result = await handoff.runDelegated(task)',
        'let result = await PhoneRuntime.shared.perform(task, with: handoff)')

import os
if os.environ.get('PHONE_HARDWARE_REVIEW') == '1':
    if not (root / 'App/PhoneCapabilities.swift').exists():
        raise ValueError('The device review requires computer preparation')
    for filename, actor in [('Runtime/LiveCore.swift', 'LiveCore'), (app, 'AppModel')]:
        with (root / filename).open('a') as out:
            out.write(f'''
extension {actor} {{
    func voiceReviewPlan() async -> (actions: String?, digits: Int, controls: Int) {{
        await core.voiceReviewPlan()
    }}
    func voiceReviewImage() async -> Data? {{ await core.voiceReviewImage() }}
    func voiceReviewVerified() async -> Bool {{ await core.voiceReviewVerified() }}
}}
''')
    with (root / core_dir / 'Core.swift').open('a') as out:
        out.write('\n' + Path('PersonalPhone/ReviewCore.swift').read_text())
Path('native/ios/PokiCore/Tests/PokiCoreTests/VoiceKeypadTests.swift').write_text(
    Path('PersonalPhone/VoiceKeypadTests.swift').read_text())
