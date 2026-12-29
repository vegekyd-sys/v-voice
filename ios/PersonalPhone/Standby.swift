import AVFoundation
import Network
import Observation
import UIKit

/// The separate Poki app previously owned AVAudioSession. Inside Voice, calls and preview
/// playback have priority. These gates work even before the phone panel has ever appeared.
@MainActor @Observable
final class PhoneStandby {
    static let shared = PhoneStandby()
    enum State { case off, waitingForAudio, playing, unavailable }
    private(set) var state = State.off
    var isPlaying: Bool { keeper.isOn && state == .playing }
    private(set) var call = false
    private var preview = false
    private var interrupted = false
    private var requested = false
    private let keeper = KeepAlive()
    private var monitor: NWPathMonitor?
    private var observers: [NSObjectProtocol] = []
    private var lastAttempt: Date?

    func setCall(_ value: Bool) {
        guard value != call else { return }
        call = value
        reconcile()
    }

    func setPreview(_ value: Bool) {
        guard value != preview else { return }
        preview = value
        reconcile()
    }

    func setRequested(_ on: Bool) {
        if on != requested {
            requested = on
            if on { observe() } else { unobserve() }
        }
        reconcile()
    }

    /// Reuse the engine's own idle tick. Don't keep asking for the audio session during a call.
    func check() {
        guard requested, !call, !preview, !interrupted, !keeper.isOn else { return }
        guard lastAttempt.map({ Date().timeIntervalSince($0) >= 30 }) ?? true else { return }
        reconcile()
    }

    func foreground() {
        // Some interruptions (for example a suspension) have no matching end notification.
        interrupted = false
        reconcile()
    }

    private func reconcile() {
        guard requested, !call, !preview, !interrupted else {
            keeper.stop()
            state = requested ? .waitingForAudio : .off
            lastAttempt = nil
            return
        }
        if !keeper.isOn {
            keeper.stop()
            lastAttempt = Date()
            try? keeper.startForPersonalVoice()
        }
        state = keeper.isOn ? .playing : .unavailable
    }

    private func observe() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification,
                                            object: nil, queue: .main) { [weak self] note in
            guard let value = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let kind = AVAudioSession.InterruptionType(rawValue: value) else { return }
            MainActor.assumeIsolated {
                guard let self, self.requested else { return }
                self.interrupted = kind == .began
                self.reconcile()
            }
        })
        observers.append(center.addObserver(forName: KeepAlive.changed, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.requested, !self.call, !self.preview, !self.interrupted else { return }
                self.state = self.keeper.isOn ? .playing : .unavailable
            }
        })
        let path = NWPathMonitor()
        path.pathUpdateHandler = { [weak self, weak path] update in
            guard update.status == .satisfied else { return }
            Task { @MainActor in
                guard let self, let path, self.monitor === path, self.requested,
                      let app = PhoneRuntime.initialized?.app, app.sessionOn, PhoneRuntime.permitted(app) else { return }
                // Cancels only a pending backoff. Never repeat a phone task or replace a healthy socket.
                app.resumeVoiceRelay()
            }
        }
        monitor = path
        path.start(queue: DispatchQueue(label: "voice.phone.standby.path", qos: .utility))
    }

    private func unobserve() {
        monitor?.cancel()
        monitor = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        interrupted = false
    }
}

extension PersonalPhonePanel {
    public static func callAudio(_ active: Bool) { PhoneStandby.shared.setCall(active) }
    public static func previewAudio(_ active: Bool) { PhoneStandby.shared.setPreview(active) }
    public static func disconnect() {
        PersonalPhoneConsent.clear()
        PhoneRuntime.initialized?.stop()
    }
}
