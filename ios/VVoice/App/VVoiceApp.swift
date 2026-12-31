import SwiftUI
import AppIntents

@main struct VVoiceApp: App {
    @Environment(\.scenePhase) private var scene
    @State private var call: CallCoordinator
    @State private var shortcutsRefreshed = false
    #if PRIVATE_PHONE
    @State private var setupVisible = CommandLine.arguments.contains("--voice-phone-setup")
    #endif
    init() {
        CallDiagnostics.record("app.init.begin")
        _call = State(initialValue: CallCoordinator.shared)
        CallDiagnostics.record("app.init.complete")
    }
    @ViewBuilder private var content: some View {
        #if DEBUG
        if CommandLine.arguments.contains("--island-visual-review") { IslandPreviewGallery() }
        else { H5CallView(call: call) }
        #else
        H5CallView(call: call)
        #endif
    }
    var body: some Scene {
        WindowGroup {
            #if VOICE_PHONE_REVIEW
            if ProcessInfo.processInfo.environment["VOICE_CALCULATOR_REVIEW"] != nil {
                NavigationStack { PhonePanel() }
            } else { voiceWindow }
            #elseif PRIVATE_PHONE
            if offlineReview {
                NavigationStack { PhonePanel() }
            } else {
                voiceWindow.safeAreaInset(edge: .top, spacing: 0) {
                    if !call.active, !setupVisible, PhonePanel.needsSetup {
                        Button { setupVisible = true } label: {
                            Label("后台操作需要 iOS 确认，点此继续", systemImage: "iphone.gen3")
                                .font(.subheadline).padding(.vertical, 10)
                                .frame(maxWidth: .infinity).background(.thinMaterial)
                        }
                    }
                }.sheet(isPresented: $setupVisible) {
                    NavigationStack {
                        PhonePanel().toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("完成") { setupVisible = false }
                            }
                        }
                    }
                }
            }
            #else
            voiceWindow
            #endif
        }
    }

    #if PRIVATE_PHONE
    private var offlineReview: Bool {
        #if targetEnvironment(simulator)
        return CommandLine.arguments.contains("--phone-offline-review")
        #else
        return false
        #endif
    }
    #endif

    private var voiceWindow: some View {
        content
            #if PRIVATE_PHONE
            .onChange(of: scene, initial: true) { _, value in PhonePanel.sceneChanged(value) }
            #endif
            .preferredColorScheme(.light)
            .onAppear { call.sceneChanged(scene); CallDiagnostics.record("app.scene.appear") }
            .onChange(of: scene) { _, value in call.sceneChanged(value) }
            .task(id: scene) {
                // Static shortcuts are extracted from the app. Refresh
                // metadata once after the foreground scene has rendered,
                // never during a background Action Button launch.
                guard scene == .active else { return }
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, scene == .active, !call.active else { return }
                UsageWidgetAccess.refreshOnForeground()
                guard !shortcutsRefreshed else { return }
                shortcutsRefreshed = true
                CallDiagnostics.record("shortcuts.refresh.begin")
                VoiceShortcuts.updateAppShortcutParameters()
                CallDiagnostics.record("shortcuts.refresh.complete")
            }
    }
}
