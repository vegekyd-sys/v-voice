import SwiftUI
import AVFoundation
import UIKit
import PokiCore

extension EnvironmentValues {
    @Entry var inDuoSplitView = false
}

@MainActor
@Observable final class PhoneRuntime {
    static let shared = PhoneRuntime()
    static weak var initialized: PhoneRuntime?
    let app: AppModel
    let chat: ChatModel

    static var endpoint: RelayAddress? {
        guard let host = Bundle.main.object(forInfoDictionaryKey: "PersonalRelayHost") as? String,
              !host.isEmpty, host.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" }),
              host.contains(".") else { return nil }
        return RelayAddress("https://" + host)
    }

    static var connection: RelayAddress? {
        #if targetEnvironment(simulator)
        if let loopback = OfflineProbe.standby { return loopback }
        #endif
        return endpoint
    }

    static var hasModel: Bool {
        #if targetEnvironment(simulator)
        if OfflineProbe.standby != nil { return true }
        #endif
        return ModelKeys.hasUsableKey
    }

    static func scope(_ model: AppModel) -> PersonalPhoneConsent? {
        guard let endpoint = connection, let key = PersonalVAuthorization.taskKey,
              model.identity.isLoaded, model.identity.error == nil, !model.identity.label.isEmpty,
              model.identity.signingKey != nil, model.identity.secrets.count == 1,
              let connector = model.identity.secrets.first else { return nil }
        return PersonalPhoneConsent(origin: endpoint.origin.absoluteString, verifier: key,
                                    phone: model.identity.label, connectorHash: connector.hash)
    }

    static func permitted(_ model: AppModel) -> Bool {
        #if VOICE_PHONE_REVIEW
        if HardwareReview.mode != nil {
            return HardwareReview.shared.active && model === initialized?.app && model.activeRelay == nil
        }
        #endif
        guard let runtime = initialized, runtime.app === model,
              model.activeRelay == connection, let binding = scope(model), binding == runtime.authorized,
              model.approvalMode == .confirm, model.classifierLevel == .everything else { return false }
        return !runtime.remembered || binding.matches()
    }

    static func systemDeclined(_ model: AppModel) {
        guard let runtime = initialized, runtime.app === model, runtime.authorized != nil else { return }
        runtime.stop()
    }

    // A signed relay alone can't open a first automation session in the background.
    // Only iOS and Poki's existing foreground gate determine when that has succeeded.
    var needsAutomation: Bool {
        #if VOICE_COMPUTER_PREPARED && (!targetEnvironment(simulator) || (DEBUG && PHONE_TRIP_TEST))
        #if targetEnvironment(simulator)
        guard TripRead.enabled else { return false }
        #endif
        guard remembered, app.sessionOn, !app.hasOpenInProcessSession else { return false }
        // A boot allowance on iOS 27 can outlive the app's accessibility client.
        // Prepare once per process while visible. An ordinary idle close keeps
        // the successful revision, so later tasks can still resume in background.
        return !app.voiceHasPreparedAutomation || !InProcessWDA.gate.withLock { $0.startedThisBoot }
        #else
        return false
        #endif
    }

    func prepareForBackground(restoring: Bool = false) {
        #if VOICE_COMPUTER_PREPARED
        guard needsAutomation, Self.permitted(app), Self.hasModel, app.capabilities.canAttemptAutomation,
              !app.passcodeConfirmationPending, !InProcessWDA.automationDeclined,
              UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable,
              !PhoneStandby.shared.call, workID == nil else { return }
        // A new boot or an expired iOS allowance needs the owner's attention.
        // Don't interrupt a Voice launch with a new system request. The regular
        // foreground prompt can only be started by the owner in that case.
        if restoring {
            guard !app.passcodeExpected,
                  AutomationAllowance.saved(in: app.storage)?.covers(boot: BootClock.current, at: Date()) == true else { return }
        }
        app.wakeRunner(asked: "owner enabled background phone tasks", updateActivity: false)
        #endif
    }

    private var authorized: PersonalPhoneConsent?
    private(set) var remembered = PersonalPhoneConsent.exists()
    private var restoration: Task<Void, Never>?
    private var workID: UUID?
    private var registrationExpiry: Task<Void, Never>?
    private var currentWork: UIBackgroundTaskIdentifier = .invalid

    private init() {
        try? FileManager.default.removeItem(at: Self.registrationURL)
        signal(SIGPIPE, SIG_IGN)
        UserDefaults.standard.set(ApprovalMode.confirm.rawValue, forKey: ApprovalChoice.modeKey)
        UserDefaults.standard.set(ApprovalLevel.everything.rawValue, forKey: ApprovalChoice.levelKey)
        // These defaults are scoped to the embedded phone agent. Never replace the Voice model.
        UserDefaults.standard.register(defaults: ["chat.provider": ModelProvider.chatgpt.rawValue,
                                                "chat.model.chatgpt": "gpt-6.1-terra"])
        _ = HistoryLock.shared
        #if VOICE_COMPUTER_PREPARED
        #if targetEnvironment(simulator)
        if OfflineProbe.standby != nil {
            #if DEBUG && PHONE_TRIP_TEST
            let transport: HTTPTransport? = TripRead.enabled ? nil : OfflineProbe.NoDevice()
            #else
            let transport: HTTPTransport? = OfflineProbe.NoDevice()
            #endif
            app = AppModel(transport: transport, imageMounted: { true },
                           prepareDiskImageOnLaunch: false, computerPrepared: true)
        } else {
            app = AppModel(prepareDiskImageOnLaunch: false, computerPrepared: true)
        }
        #else
        app = AppModel(prepareDiskImageOnLaunch: false, computerPrepared: true)
        #endif
        #else
        #if targetEnvironment(simulator)
        if OfflineProbe.standby != nil {
            app = AppModel(transport: OfflineProbe.NoDevice(), prepareDiskImageOnLaunch: false)
            app.setup.loopback = .proxy
        } else {
            app = AppModel(prepareDiskImageOnLaunch: false)
        }
        #else
        app = AppModel(prepareDiskImageOnLaunch: false)
        #endif
        #endif
        chat = ChatModel(app: app)
        AskPoki.install(app: app, chat: chat)
        Self.initialized = self
        // A removed account cannot leave an unattended receiver running.
        NotificationCenter.default.addObserver(forName: ModelKeys.changed, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.authorized != nil || self.remembered, !PhoneRuntime.hasModel else { return }
                self.stop()
            }
        }
    }

    static var registrationURL: URL { URL.cachesDirectory.appendingPathComponent("voice-phone-registration.json") }
    static var preparing: Bool { CommandLine.arguments.contains("--voice-phone-setup") }

    static func sessionChanged(_ model: AppModel) {
        guard let runtime = initialized, runtime.app === model else { return }
        if !model.sessionOn { runtime.authorized = nil }
        PhoneStandby.shared.setRequested(model.sessionOn && runtime.remembered && permitted(model))
    }

    static func checkStandby(_ model: AppModel) {
        guard let runtime = initialized, runtime.app === model, runtime.remembered, model.sessionOn else { return }
        guard permitted(model) else { runtime.stop(); return }
        PhoneStandby.shared.check()
    }

    private func remember(_ scope: PersonalPhoneConsent?) {
        if let scope { scope.save() } else { PersonalPhoneConsent.clear() }
        remembered = scope != nil
    }

    func restoreIfNeeded() {
        guard remembered, !app.sessionOn, !app.sessionStarting else { return }
        restoration?.cancel()
        restoration = Task { [weak self] in
            guard let self else { return }
            await app.identity.waitUntilLoaded()
            guard !Task.isCancelled, remembered, !app.sessionOn, !app.sessionStarting,
                  UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable,
                  app.identity.error == nil else { return }
            // Never create a new connector, silently follow a changed verifier, or enable an old
            // wantsOn setting on launch. Preserve the real binding when the network is down.
            guard let scope = Self.scope(app), scope.matches(), app.activeRelay == Self.connection,
                  app.approvalMode == .confirm, app.classifierLevel == .everything else {
                remember(nil)
                return
            }
            start(keep: true, restoring: true)
        }
    }

    func leftForeground() {
        restoration?.cancel()
        restoration = nil
    }

    func start(keep: Bool, restoring: Bool = false) {
        guard !app.sessionOn, !app.sessionStarting, let endpoint = Self.connection,
              PersonalVAuthorization.taskKey != nil, app.identity.isLoaded, app.identity.error == nil,
              app.identity.secrets.count <= 1, Self.hasModel else { return }
        #if VOICE_COMPUTER_PREPARED
        guard app.capabilities.canAttemptAutomation else { return }
        #endif
        if !restoring {
            leftForeground()
            if app.identity.secrets.isEmpty { _ = app.addConnector(name: "V") }
            guard app.setRelay(endpoint.origin.absoluteString) else { return }
            app.setRelayEnabled(true)
        }
        guard let scope = Self.scope(app), app.activeRelay == endpoint, let connector = app.identity.secrets.first,
              !restoring || (keep && remembered && scope.matches()) else { return }
        app.becameActive()
        authorized = scope
        remember(keep ? scope : nil)
        guard Self.permitted(app) else { stop(); return }
        app.askPokiTool = true
        #if targetEnvironment(simulator)
        if OfflineProbe.standby != nil {
            OfflineProbe.recordIdentity(label: app.identity.label, hash: connector.hash)
        }
        #endif
        app.startSession()
        if keep { prepareForBackground(restoring: restoring) }
        #if !targetEnvironment(simulator)
        // On a developer-assisted first setup only, write the public identity and connector
        // digest after explicit consent. The private key and the connector never leave Keychain.
        if !restoring, Self.preparing, app.sessionOn {
            let receipt = ["label": app.identity.label, "secretHash": connector.hash]
            do {
                try JSONEncoder().encode(receipt).write(to: Self.registrationURL, options: [.atomic, .completeFileProtection])
                registrationExpiry?.cancel()
                registrationExpiry = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(600))
                    if !Task.isCancelled { self?.clearRegistration() }
                }
            } catch {
                stop()
                return
            }
        }
        #endif
    }

    private func clearRegistration() {
        registrationExpiry?.cancel()
        registrationExpiry = nil
        try? FileManager.default.removeItem(at: Self.registrationURL)
    }

    // The lease covers one verified owner task, only while that task is still running.
    // If iOS needs the time back we stop the task, including pending approvals.
    func perform(_ task: String, with handoff: ChatModel) async -> (text: String, success: Bool?) {
        guard Self.permitted(app), app.sessionOn, Self.hasModel, workID == nil else {
            return ("This iPhone is not available for that task.", false)
        }
        if app.passcodeConfirmationPending ||
           (needsAutomation && UIApplication.shared.applicationState != .active) {
            return ("result: not done: 请在 V Voice 完成 iOS 自动化确认。此次任务未执行。", false)
        }
        let id = UUID()
        workID = id
        // Use the limited UIKit allowance only without an active background audio session.
        // A long task in standby must not hold a separate 30-second assertion past its expiry.
        if !PhoneStandby.shared.isPlaying {
            currentWork = UIApplication.shared.beginBackgroundTask(withName: "V Voice phone task") { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.workID == id else { return }
                    // This lease covers one job only. Stop uncompleted work; don't revoke the
                    // owner's saved opt-in, and never expire a newer lease from an old handler.
                    if self.remembered { self.cancelWork() } else { self.stop() }
                }
            }
        }
        defer { if workID == id { endWork() } }
        #if targetEnvironment(simulator)
        if OfflineProbe.standby != nil {
            OfflineProbe.recordReceipt(lease: currentWork != .invalid)
            #if DEBUG && PHONE_TRIP_TEST
            if task == "fixture: read itinerary" { return await TripRead.run(app) }
            #endif
            let result = await OfflineProbe.fixture(task)
            return (result.text, !result.isError)
        }
        #endif
        return await VoiceKeypad.$enabled.withValue(true) {
            await handoff.runDelegated(task)
        }
    }

    private func endWork() {
        workID = nil
        guard currentWork != .invalid else { return }
        UIApplication.shared.endBackgroundTask(currentWork)
        currentWork = .invalid
    }

    private func cancelWork() {
        if let id = AskPoki.liveSessionID { AskPoki.live(id)?.stop(endingAutomation: false) }
        for item in app.approvals { app.resolve(item, approved: false) }
        endWork()
    }

    func stop() {
        leftForeground()
        remember(nil)
        authorized = nil
        PhoneStandby.shared.setRequested(false)
        clearRegistration()
        cancelWork()
        app.stopSession()
        app.setRelayEnabled(false)
        app.askPokiTool = false
    }
}

public struct PersonalPhonePanel: View {
    private let runtime = PhoneRuntime.shared
    public init() {}
    public static var needsSetup: Bool {
        // Observe the first transition out of .off, even when the main window rendered
        // before the lazy creation of PhoneRuntime during a remembered launch.
        guard PhoneStandby.shared.state != .off, let runtime = PhoneRuntime.initialized,
              runtime.needsAutomation else { return false }
        return runtime.app.passcodeConfirmationPending || !runtime.app.preparingPhone
    }
    public static var summary: String {
        guard let runtime = PhoneRuntime.initialized else { return "接收飞书和语音任务，管理授权" }
        if !runtime.app.approvals.isEmpty || runtime.app.handoffText != nil || runtime.app.passcodeConfirmationPending {
            return "任务正在等待你确认"
        }
        if runtime.app.sessionOn {
            if runtime.app.relayStatus != .ready { return "正在重新连接 V" }
            if runtime.needsAutomation { return needsSetup ? "等待确认自动化权限" : "正在准备自动化" }
            switch PhoneStandby.shared.state {
            case .playing: return "已连接 · 可在后台接单"
            case .waitingForAudio: return "已连接 · 通话或试听优先"
            case .unavailable: return "已连接 · 后台接单暂不可用"
            case .off: return "已连接 · 仅本次允许"
            }
        }
        return runtime.remembered ? "等待恢复连接" : "接收飞书和语音任务，管理授权"
    }

    public static func sceneChanged(_ phase: ScenePhase) {
        if phase == .active && PersonalPhoneConsent.exists() {
            PhoneRuntime.shared.restoreIfNeeded()
        }
        guard let runtime = PhoneRuntime.initialized else { return }
        let model = runtime.app
        if phase != .active { runtime.leftForeground() }
        if phase == .background { model.wentToBackground() }
        if phase == .active { PhoneStandby.shared.foreground() }
        if phase == .active && (model.sessionOn || model.sessionStarting || model.pairingUnderWay) {
            model.becameActive()
            if model.sessionOn, model.activeRelay != nil, PhoneRuntime.permitted(model) {
                model.resumeVoiceRelay()
            }
        }
    }
    @ViewBuilder private var panel: some View {
        #if VOICE_PHONE_REVIEW
        if HardwareReview.mode != nil { HardwareReviewPanel() } else { DeviceSettings() }
        #else
        DeviceSettings()
        #endif
    }
    public var body: some View {
        panel
            .environment(runtime.app)
            .environment(runtime.chat)
            .environment(\.locale, Locale(identifier: "zh-Hans"))
            .alert("允许 iOS 开启自动化？", isPresented: Binding(
                get: { runtime.app.passcodeHeadsUp },
                set: { if !$0 { runtime.app.passcodeHeadsUp = false } }
            )) {
                Button("取消", role: .cancel) { runtime.stop() }
                Button("继续") { runtime.app.continueAfterPasscodeHeadsUp() }
            } message: {
                Text("重启后首次使用，iOS 可能会要求你在系统界面输入设备密码。V Voice 不接收密码。取消将停止接单并清除自动连接。")
            }
    }
}

private struct DeviceSettings: View {
    @Environment(AppModel.self) private var model
    @State private var confirm = false
    @State private var signedIn = PhoneRuntime.hasModel
    @State private var accountSheet = false
    @State private var modelName = ModelKeys.selectedModelName
    private var ready: Bool {
        #if VOICE_COMPUTER_PREPARED
        model.capabilities.canAttemptAutomation
        #else
        true
        #endif
    }
    private func refreshAccount() {
        signedIn = PhoneRuntime.hasModel
        modelName = ModelKeys.selectedModelName
    }
    private var configured: Bool { PhoneRuntime.connection != nil && PersonalVAuthorization.taskKey != nil }
    private var standbyText: String {
        if PhoneRuntime.shared.needsAutomation {
            return PersonalPhonePanel.needsSetup ? "等待确认" : "正在准备自动化"
        }
        switch PhoneStandby.shared.state {
        case .playing: return "已开启"
        case .waitingForAudio: return PhoneStandby.shared.call ? "通话中" : "音频中断"
        case .unavailable: return "暂不可用"
        case .off: return PhoneRuntime.shared.remembered ? "等待恢复" : "未开启"
        }
    }
    private var busy: Bool { model.sessionOn || model.sessionStarting }
    private var status: String {
        switch model.relayStatus {
        case .ready: "已连接"
        case .connecting: "正在连接"
        case .off: model.sessionStarting ? "正在启动" : "已关闭"
        case .offline: "离线"
        }
    }

    var body: some View {
        List {
            Section {
                LabeledContent("手机任务", value: status)
                LabeledContent("后台接单", value: standbyText)
                if PersonalPhonePanel.needsSetup && !model.passcodeConfirmationPending {
                    Button("准备后台操作") { PhoneRuntime.shared.prepareForBackground() }
                }
                if busy || PhoneRuntime.shared.remembered {
                    Button("停止并断开", role: .destructive) { PhoneRuntime.shared.stop() }
                }
                if !busy {
                    if !signedIn {
                        Button { accountSheet = true } label: {
                            Label("登录 ChatGPT", systemImage: "person.crop.circle")
                        }
                    }
                    Button { confirm = true } label: {
                        Label("允许 V 操作这台 iPhone", systemImage: "iphone.gen3")
                    }
                    .disabled(!configured || !signedIn || !ready || !model.identity.isLoaded
                              || model.identity.secrets.count > 1 || model.identity.error != nil)
                }
                if let problem = model.problem { Text(problem).foregroundStyle(.red) }
                if model.identity.error != nil || model.identity.secrets.count > 1 {
                    Text("无法确认唯一的设备身份，控制已停用。").foregroundStyle(.red)
                }
            } footer: {
                if !configured {
                    Text("此测试包未配置 V 中继和验签公钥，不会接收远程任务。")
                } else if !ready {
                    Text("请用数据线连接 Mac，准备这台 iPhone 的开发者服务。")
                } else if !signedIn {
                    Text("使用已有的 ChatGPT 订阅处理手机任务。登录不会更改 V Voice 的账号或通话模型。")
                } else if busy && model.relayStatus != .ready && PhoneRuntime.preparing {
                    Text("等待 V 确认本机绑定。请保持此页面打开。")
                } else if PhoneRuntime.shared.needsAutomation {
                    Text("请留在此页，按 iOS 提示确认。等后台接单显示「已开启」后再切到飞书。")
                } else if PhoneStandby.shared.state == .unavailable {
                    Text("后台音频暂时不可用。请保持 V Voice 在前台，稍后会自动重试。")
                } else if PhoneRuntime.shared.remembered {
                    Text("打开 V Voice 自动连接。手机解锁时可以切到飞书发任务。停止并断开会取消自动连接。")
                } else if busy {
                    Text("仅本次允许。切换应用后可能离线。停止后可重新选择保持连接。")
                } else {
                    Text("本人语音、飞书和后台 V 共用这台手机。选择保持连接后，打开 V Voice 就会自动连接。")
                }
            }
            pending
            Section("设备与模型") {
                #if VOICE_COMPUTER_PREPARED
                LabeledContent("开发者服务", value: ready ? "已就绪" : "需连接 Mac")
                #else
                ForEach(SetupStep.shown.filter { $0 != .background && $0 != .runner }) { step in
                    NavigationLink { SetupStepPage(step: step) } label: { SetupStepRow(step: step) }
                }
                #endif
                NavigationLink { ModelSettingsView() } label: {
                    LabeledContent("手机任务模型", value: modelName)
                }
            }.disabled(busy)
            Section {
                Label("敏感操作需本人确认", systemImage: "checkmark.shield")
                Label("锁屏时不会自动解锁", systemImage: "lock")
            } footer: {
                Text("保持连接会播放静音音频，增加耗电，待命时不用麦克风或定位。系统暂停或强退后请重新打开 V Voice。需要本人确认时请回到这里。")
            }
        }
        .navigationTitle("控制这台 iPhone")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { refreshAccount() }
        .onReceive(NotificationCenter.default.publisher(for: ModelKeys.changed)) { _ in refreshAccount() }
        .sheet(isPresented: $accountSheet, onDismiss: refreshAccount) {
            ChatGPTSignIn().outsideStartFlow()
        }
        .confirmationDialog("允许 V 查看屏幕并操作其他应用？", isPresented: $confirm, titleVisibility: .visible) {
            Button("允许并保持连接") { PhoneRuntime.shared.start(keep: true) }
            Button("仅本次允许") { PhoneRuntime.shared.start(keep: false) }
            Button("取消", role: .cancel) {}
        } message: {
            Text("任务可能向 V 和所选模型发送屏幕内容。保持连接会播放静音音频，增加耗电。下次打开会自动连接，可随时停止。")
        }
        #if targetEnvironment(simulator)
        .task { await OfflineProbe.runIfRequested() }
        #else
        #if !VOICE_COMPUTER_PREPARED
        .onAppear { model.loopback.resume() }
        #endif
        #endif
    }

    @ViewBuilder private var pending: some View {
        if model.passcodeConfirmationPending {
            Section("等待本人确认") {
                Text("首次自动化操作需要在本机确认。只有 iOS 系统界面会要求输入设备密码。")
                Button("继续授权") { model.continueAfterPasscodeHeadsUp() }
                Button("取消", role: .cancel) { PhoneRuntime.shared.stop() }
            }
        }
        if let approval = model.approvals.first {
            Section("等待本人确认") {
                Text(verbatim: approval.app)
                Text(verbatim: approval.summary)
                ApprovalAskCard(title: approval.reason, expires: approval.expires) { allowed in
                    guard model.approvals.first?.id == approval.id, approval.expires > Date() else { return }
                    model.resolve(approval, approved: allowed)
                }.id(approval.id)
            }
        }
        if let message = model.handoffText {
            Section("请在手机上处理") {
                Text(verbatim: message)
                Button("已处理") { model.handoffDoneInApp() }
            }
        }
    }
}

extension PersonalVAuthorization {
    static var taskKey: String? {
        #if targetEnvironment(simulator)
        if OfflineProbe.enabled || OfflineProbe.standby != nil { return ProcessInfo.processInfo.environment["PHONE_TEST_PUBLIC_KEY"] }
        #endif
        return configuredKey
    }
}

#if targetEnvironment(simulator)

// Only in an isolated simulator. Exercise the same LiveCore and real v-iphone relay,
// without a device session, model, phone credentials, or access to a screen.
@MainActor
enum OfflineProbe {
    static var enabled: Bool {
        CommandLine.arguments.contains("--phone-offline-review") &&
        PhoneRuntime.endpoint == nil && PersonalVAuthorization.configuredKey == nil
    }

    // Unlike the minimal offline probe, this variant exercises the real host session and
    // foreground restoration. It requires an unbound simulator build and a loopback relay.
    static var standby: RelayAddress? {
        let env = ProcessInfo.processInfo.environment
        guard CommandLine.arguments.contains("--phone-standby-review"), !enabled,
              PhoneRuntime.endpoint == nil, PersonalVAuthorization.configuredKey == nil,
              let port = UInt16(env["PHONE_TEST_PORT"] ?? ""), port > 1024,
              env["PHONE_TEST_PUBLIC_KEY"]?.utf8.count == 43 else { return nil }
        return RelayAddress("http://127.0.0.1:\(port)")
    }

    static func recordIdentity(label: String, hash: String) {
        let values = ["label": label, "secretHash": hash]
        try? JSONEncoder().encode(values).write(to: URL.temporaryDirectory.appendingPathComponent("probe.json"), options: .atomic)
    }

    private static var receipts = [[String: Any]]()
    static func recordReceipt(lease: Bool) {
        let session = AVAudioSession.sharedInstance()
        let state = UIApplication.shared.applicationState
        receipts.append(["background": state == .background, "lease": lease,
                         "playing": PhoneStandby.shared.isPlaying,
                         "mix": session.categoryOptions.contains(.mixWithOthers),
                         "outputOnly": session.category == .playback,
                         "uptime": ProcessInfo.processInfo.systemUptime])
        try? JSONSerialization.data(withJSONObject: receipts)
            .write(to: URL.temporaryDirectory.appendingPathComponent("standby-receipts.json"), options: .atomic)
    }

    // The relay, session, task parsing and signature checks are real. No model or device access.
    static func fixture(_ task: String) async -> PokiCore.ToolAnswer {
        let answer: String
        switch task {
        case "fixture: 263 * 37":
            answer = "fixture: \(263 * 37)"
        case "fixture: 29 * 31":
            // Hold the phone while the other local entry asks for the same device.
            // No model, phone transport or real call is available in this build.
            do { try await Task.sleep(for: .milliseconds(800)) }
            catch { return PokiCore.ToolAnswer(text: "result: not done: cancelled", jpeg: nil, isError: true) }
            answer = "result: done: Calculator\nanswer (field): \(29 * 31)"
        case "fixture: 47 * 13", "fixture: slow 47 * 13":
            if task == "fixture: slow 47 * 13" {
                do { try await Task.sleep(for: .seconds(66)) }
                catch { return PokiCore.ToolAnswer(text: "result: not done: cancelled", jpeg: nil, isError: true) }
            }
            answer = "result: done: Calculator\nanswer (field): \(47 * 13)"
        case "fixture: 53 * 17":
            answer = "result: done: Calculator\nanswer (field): \(53 * 17)"
        default:
            return PokiCore.ToolAnswer(text: "unknown fixture", jpeg: nil, isError: true)
        }
        return PokiCore.ToolAnswer(text: answer, jpeg: nil, isError: false)
    }

    struct NoDevice: HTTPTransport {
        func send(method: String, url: URL, body: Data?, timeout: Double) async throws -> (status: Int, body: Data) {
            throw TransportError.refused
        }
    }

    static func runIfRequested() async {
        guard enabled,
              let port = UInt16(ProcessInfo.processInfo.environment["PHONE_TEST_PORT"] ?? ""), port > 1024,
              let local = RelayAddress("http://127.0.0.1:\(port)") else { return }
        let model = PhoneRuntime.shared.app
        await model.identity.waitUntilLoaded()
        guard !PhoneRuntime.permitted(model), !model.sessionOn,
              model.approvalMode == .confirm, model.classifierLevel == .everything,
              let key = model.identity.signingKey, model.identity.error == nil else { return }
        let connector = model.identity.secrets.first ?? model.addConnector(name: "V")
        let hash = connector.hash
        let host = AppCoreHost()
        host.update(key: key, hashes: [hash])
        let core = LiveCore(host: host, transport: NoDevice())
        core.setHostTools([HostTool(name: "ask_poki", description: AskPoki.description, schemaJSON: AskPoki.schema) { args, session, timeLeft in
            await AskPoki.run(arguments: args, session: session, timeLeft: timeLeft)
        }])
        let file = URL.temporaryDirectory.appendingPathComponent("probe.json")
        do {
            let values = ["label": base32(key.publicKey.rawRepresentation), "secretHash": hash]
            try JSONEncoder().encode(values).write(to: file, options: .atomic)
            core.start(relay: local)
            defer { core.stop(); try? FileManager.default.removeItem(at: file) }
            try await Task.sleep(for: .seconds(45))
        } catch { return }
    }
}
#endif
