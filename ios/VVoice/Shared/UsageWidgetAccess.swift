import AppIntents
import Foundation
import Security
import WidgetKit

/// A widget button interaction reloads its timeline when perform returns.
/// Only the existing timeline provider reads the scoped credential and fetches data.
struct RefreshRelayUsageIntent: AppIntent {
    static let title: LocalizedStringResource = "刷新订阅用量"
    static var isDiscoverable: Bool { false }
    static var supportedModes: IntentModes { .background }
    func perform() async throws -> some IntentResult { .result() }
}

#if !VOICE_WIDGET
struct UsageReloadPolicy {
    private var lastRequest: ContinuousClock.Instant?

    mutating func shouldReload(now: ContinuousClock.Instant, accessChanged: Bool, bound: Bool) -> Bool {
        // Always invalidate the previous account's timeline, including on sign-out.
        guard accessChanged || bound else { return false }
        if !accessChanged, let lastRequest, now - lastRequest < .seconds(300) { return false }
        lastRequest = now
        return true
    }
}
#endif

/// The extension gets only the read-only usage endpoint and its scoped bearer.
struct UsageWidgetAccess: Codable, Equatable {
    static let kind = "com.versa.vvoice.relay-usage"
    let endpoint: URL
    let bearer: String

    private static var query: [String: Any]? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "VVoiceUsageAccessGroup") as? String,
              !group.isEmpty else { return nil }
        return [kSecClass as String: kSecClassGenericPassword,
                kSecAttrAccessGroup as String: group,
                kSecAttrService as String: "com.versa.vvoice.widget.usage",
                kSecAttrAccount as String: "personal"]
    }

    static func read() -> Self? {
        guard var q = query else { return nil }
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess,
              let bytes = result as? Data else { return nil }
        return try? JSONDecoder().decode(Self.self, from: bytes)
    }

    #if !VOICE_WIDGET
    @MainActor private static var reloadPolicy = UsageReloadPolicy()

    @MainActor static func refreshOnForeground() {
        reloadIfNeeded(accessChanged: false, bound: read() != nil)
    }

    @MainActor static func reloadIfNeeded(accessChanged: Bool, bound: Bool) {
        if reloadPolicy.shouldReload(now: .now, accessChanged: accessChanged, bound: bound) {
            WidgetCenter.shared.reloadTimelines(ofKind: kind)
        }
    }

    static func replace(with newValue: Self?) -> Bool {
        guard let q = query, read() != newValue else { return false }
        guard let newValue else { return SecItemDelete(q as CFDictionary) == errSecSuccess }
        guard let bytes = try? JSONEncoder().encode(newValue) else { return false }
        let attrs: [String: Any] = [kSecValueData as String: bytes,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let status = SecItemUpdate(q as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(q.merging(attrs) { _, rhs in rhs } as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }
    #endif
}
