import Foundation
@preconcurrency import CoreLocation

struct DeviceLocationResult: Sendable {
    var reason: String?
    var latitude: Double = 0
    var longitude: Double = 0
    var horizontalAccuracyM: Double = 0
    var capturedAt: Date = .distantPast
    var reducedAccuracy = false
    var wire: [String: Any] {
        if let reason { return ["ok": false, "reason": reason] }
        return ["ok": true, "source": "core_location", "latitude": latitude, "longitude": longitude,
                "horizontalAccuracyM": horizontalAccuracyM, "capturedAt": capturedAt.timeIntervalSince1970 * 1000,
                "coordinateSystem": "WGS84", "accuracyAuthorization": reducedAccuracy ? "reduced" : "full"]
    }
    static func reading(_ location: CLLocation, reduced: Bool, now: Date = Date()) -> Self? {
        let age = now.timeIntervalSince(location.timestamp)
        guard CLLocationCoordinate2DIsValid(location.coordinate), location.horizontalAccuracy.isFinite,
              location.horizontalAccuracy >= 0, location.horizontalAccuracy <= 100_000, age >= -5, age <= 120 else { return nil }
        return .init(latitude: location.coordinate.latitude, longitude: location.coordinate.longitude,
                     horizontalAccuracyM: location.horizontalAccuracy, capturedAt: location.timestamp, reducedAccuracy: reduced)
    }
    /// The position the system already has (its last fix, for any app), from the last two minutes and good to a
    /// couple of streets (110 s: the service takes up to 120 s, and the answer still has to reach it): answered at once instead of a new one (12-09, calls 890b35e9 and c02a2b58: each new fix took
    /// 7–10 s, and one failed after 10 s). The service marks one older than 30 s approximate.
    static func recent(_ location: CLLocation?, reduced: Bool, now: Date = Date()) -> Self? {
        guard let location, now.timeIntervalSince(location.timestamp) <= 110, location.horizontalAccuracy <= 200 else { return nil }
        return reading(location, reduced: reduced, now: now)
    }
}

@MainActor protocol DeviceLocationProviding {
    func locate(foreground: Bool, liveActivity: Bool) async -> DeviceLocationResult
    func cancel()
}

/// No continuous tracking, persisted coordinates or Always authorization.
/// The call coordinator owns cancellation and never delegates this to WKWebView.
@MainActor final class DeviceLocation: NSObject, DeviceLocationProviding, @preconcurrency CLLocationManagerDelegate {
    static var declaration: [String: Any] {
        let status: String
        switch CLLocationManager().authorizationStatus {
        case .denied, .restricted: status = "denied"
        case .authorizedAlways, .authorizedWhenInUse: status = "available"
        default: status = "prompt"
        }
        return ["version": 1, "capabilities": ["location.current": ["status": status]]]
    }
    var onCapabilityChange: (() -> Void)?
    private let manager = CLLocationManager()
    private var waiting: CheckedContinuation<DeviceLocationResult, Never>?
    private var timeout: Task<Void, Never>?
    private var requestID: UUID?
    private var requestStarted = false
    private var best: DeviceLocationResult?
    private var settled = false
    private var settle: Task<Void, Never>?
    override init() { super.init(); manager.delegate = self; manager.desiredAccuracy = kCLLocationAccuracyHundredMeters }
    func locate(foreground: Bool, liveActivity: Bool) async -> DeviceLocationResult {
        guard waiting == nil else { return .init(reason: "unavailable") }
        let id = UUID()
        let servicesEnabled = await Task.detached(priority: .utility) { CLLocationManager.locationServicesEnabled() }.value
        guard !Task.isCancelled else { return .init(reason: "cancelled") }
        guard waiting == nil else { return .init(reason: "unavailable") }
        guard servicesEnabled else { return .init(reason: "services_disabled") }
        switch manager.authorizationStatus {
        case .denied: return .init(reason: "denied")
        case .restricted: return .init(reason: "restricted")
        case .notDetermined where !foreground: return .init(reason: "needs_foreground")
        default: break
        }
        guard foreground || liveActivity else { return .init(reason: "no_live_activity") }
        if [.authorizedAlways, .authorizedWhenInUse].contains(manager.authorizationStatus),
           let fix = DeviceLocationResult.recent(manager.location, reduced: manager.accuracyAuthorization == .reducedAccuracy) { return fix }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard !Task.isCancelled else { continuation.resume(returning: .init(reason: "cancelled")); return }
                waiting = continuation; requestID = id; requestStarted = false
                timeout = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(20))
                    guard !Task.isCancelled else { return }; self?.finish(.init(reason: "timeout"))
                }
                if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
                else { requestFix() }
            }
        } onCancel: { Task { @MainActor [weak self] in
            guard let self, self.requestID == id else { return }; self.cancel()
        } }
    }
    private func requestFix() {
        guard waiting != nil, !requestStarted else { return }; requestStarted = true
        // A live call already owns the Live Activity. The one-shot acquisition
        // may continue while locked; it ends on completion, timeout or hangup.
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        // Not requestLocation(): it waits for the accuracy asked for, up to about 10 s, and fails indoors where it
        // never comes. The first fix good to 100 m answers; after 1.5 s the best so far does (approximate), or the
        // first one to come after that. The updates stop with the answer.
        manager.startUpdatingLocation()
        settle = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1500))
            guard !Task.isCancelled, let self, self.waiting != nil else { return }
            if let best = self.best { self.finish(best) } else { self.settled = true }
        }
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        onCapabilityChange?()
        guard waiting != nil else { return }
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse: requestFix()
        case .denied: finish(.init(reason: "denied"))
        case .restricted: finish(.init(reason: "restricted"))
        default: break
        }
    }
    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard waiting != nil else { return }
        let valid = locations.compactMap { DeviceLocationResult.reading($0, reduced: manager.accuracyAuthorization == .reducedAccuracy) }
        guard let fix = valid.min(by: { $0.horizontalAccuracyM < $1.horizontalAccuracyM }) else { return }
        if best.map({ fix.horizontalAccuracyM < $0.horizontalAccuracyM }) ?? true { best = fix }
        if let best, best.horizontalAccuracyM <= 100 || settled { finish(best) }
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // While updating, "not known yet" is not a failure: the next fix may come (the overall timeout still ends it).
        if (error as? CLError)?.code == .locationUnknown { return }
        finish(.init(reason: (error as? CLError)?.code == .denied ? "denied" : "unavailable"))
    }
    func cancel() { finish(.init(reason: "cancelled")) }
    private func finish(_ result: DeviceLocationResult) {
        let continuation = waiting; waiting = nil; requestID = nil; requestStarted = false
        timeout?.cancel(); timeout = nil; settle?.cancel(); settle = nil; best = nil; settled = false
        manager.stopUpdatingLocation(); manager.allowsBackgroundLocationUpdates = false
        continuation?.resume(returning: result)
    }
}
