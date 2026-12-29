import SwiftUI
import PhoneEngine

struct PhonePanel: View {
    static var needsSetup: Bool { PersonalPhonePanel.needsSetup }
    static var summary: String { PersonalPhonePanel.summary }
    static func sceneChanged(_ phase: ScenePhase) { PersonalPhonePanel.sceneChanged(phase) }
    static func callAudio(_ active: Bool) { PersonalPhonePanel.callAudio(active) }
    static func previewAudio(_ active: Bool) { PersonalPhonePanel.previewAudio(active) }
    static func disconnect() { PersonalPhonePanel.disconnect() }
    var body: some View {
        PersonalPhonePanel()
            .tint(VoiceStyle.purple)
    }
}
