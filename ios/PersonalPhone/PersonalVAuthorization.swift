import CryptoKit
import Foundation

/// This is a public verification key, unique to the owner's private candidate.
/// Normal Poki builds have no key, and changing the key requires a new consent.
@MainActor
final class PersonalVAuthorization {
    static var configuredKey: String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "PokiPersonalVKey") as? String,
              decodeKey(value) != nil else { return nil }
        return value
    }

    private static func decodeKey(_ value: String) -> Curve25519.Signing.PublicKey? {
        guard value.utf8.count == 43,
              let data = Data(base64Encoded: value.replacingOccurrences(of: "-", with: "+")
                  .replacingOccurrences(of: "_", with: "/") + "="), data.count == 32 else { return nil }
        return try? Curve25519.Signing.PublicKey(rawRepresentation: data)
    }

    /// Verify the complete hand-off, independent of the external client's display name.
    /// Only the private server can authorize a task. Check/status/look/do cannot create a grant.
    static func accept(_ proof: Any?, session: String?, task: String, key: String?,
                       now: Date = Date(), defaults: UserDefaults = .standard) -> PersonalVAuthorization? {
        guard let key, let verifier = decodeKey(key),
              let session, UUID(uuidString: session) != nil, session.utf8.count == 36,
              !task.isEmpty, task.utf8.count <= 6000,
              let fields = proof as? [String: String], fields.count == 3,
              let issued = fields["at"], let time = Int64(issued), String(time) == issued,
              let nonce = fields["id"], UUID(uuidString: nonce) != nil, nonce.utf8.count == 36,
              let encoded = fields["signature"], encoded.utf8.count == 88,
              let signature = Data(base64Encoded: encoded), signature.count == 64 else { return nil }
        let timestamp = Int64(now.timeIntervalSince1970)
        guard time >= timestamp - 45, time <= timestamp + 5 else { return nil }
        let bytes = Data(["poki.personal-v.1", session, issued, nonce, task].joined(separator: "\n").utf8)
        guard verifier.isValidSignature(signature, for: bytes) else { return nil }
        let cacheKey = "personalV.recentRequests.v1"
        var recent = (defaults.dictionary(forKey: cacheKey) as? [String: Int64] ?? [:])
            .filter { $0.value >= timestamp - 60 }
        guard recent[nonce] == nil, recent.count < 128 else { return nil }
        recent[nonce] = time
        defaults.set(recent, forKey: cacheKey)
        return PersonalVAuthorization()
    }

    private init() {}
}

/// Only an explicit "keep connected" decision for this exact phone/relay pair can survive launch.
/// The phone private key and connector stay in the original Keychain. Neither is copied here.
/// A one-run grant (including previous builds' wantsOn bit) is deliberately not a saved decision.
struct PersonalPhoneConsent: Equatable {
    private static let key = "personalV.standby.v1"
    private let fingerprint: Data

    init(origin: String, verifier: String, phone: String, connectorHash: String) {
        let fields = [Self.key, origin, verifier, phone, connectorHash]
        fingerprint = Data(SHA256.hash(data: Data(fields.joined(separator: "\u{0}").utf8)))
    }

    func save(in defaults: UserDefaults = .standard) { defaults.set(fingerprint, forKey: Self.key) }
    static func clear(in defaults: UserDefaults = .standard) { defaults.removeObject(forKey: key) }
    static func exists(in defaults: UserDefaults = .standard) -> Bool { defaults.data(forKey: key) != nil }

    func matches(in defaults: UserDefaults = .standard) -> Bool {
        defaults.data(forKey: Self.key) == fingerprint
    }
}
