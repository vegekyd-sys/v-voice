import CryptoKit
import Foundation
import XCTest
@testable import Poki

final class PersonalVAuthorizationTests: XCTestCase {
    @MainActor
    func testOneVerifiedOwnerRequestCannotAuthorizeOtherWork() async throws {
        let suite = "personal-v-test-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = Curve25519.Signing.PrivateKey()
        let pin = key.publicKey.rawRepresentation.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        let id = UUID().uuidString
        let session = UUID().uuidString
        let task = "Read 263 × 37 from Calculator"
        let at = Date(timeIntervalSince1970: 12345678)
        let text = ["poki.personal-v.1", session, "12345678", id, task].joined(separator: "\n")
        let proof = ["at":"12345678","id":id,"signature":try key.signature(for: Data(text.utf8)).base64EncodedString()]
        func accept(_ scope: String?, _ job: String, _ publicKey: String?, _ time: Date) -> PersonalVAuthorization? {
            PersonalVAuthorization.accept(proof, session: scope, task: job, key: publicKey, now: time, defaults: defaults)
        }
        XCTAssertNil(accept(nil, task, pin, at))
        XCTAssertNil(accept(session, task, nil, at))
        XCTAssertNil(accept(UUID().uuidString, task, pin, at))
        XCTAssertNil(accept(session, task + "!", pin, at))
        XCTAssertNil(accept(session, task, pin, at.addingTimeInterval(46)))
        XCTAssertNil(accept(session, task, pin, at.addingTimeInterval(-6)))
        _ = try XCTUnwrap(accept(session, task, pin, at))
        XCTAssertNil(accept(session, task, pin, at))
    }
}

extension PersonalVAuthorizationTests {
    func testRememberOnlyExplicitOptInForThisBinding() throws {
        let suite = "voice-standby-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "computerPrepared.wantsOn")
        defaults.set(true, forKey: "wantsOn")
        defaults.set(true, forKey: "askPoki.on")
        let fields = ["https://example.invalid", "verification", "phone", "connector"]
        func consent(_ a: [String]) -> PersonalPhoneConsent {
            PersonalPhoneConsent(origin: a[0], verifier: a[1], phone: a[2], connectorHash: a[3])
        }
        XCTAssertFalse(PersonalPhoneConsent.exists(in: defaults))
        XCTAssertFalse(consent(fields).matches(in: defaults))
        consent(fields).save(in: defaults)
        XCTAssertTrue(consent(fields).matches(in: defaults))
        for index in fields.indices {
            var changed = fields
            changed[index] += "-other"
            XCTAssertFalse(consent(changed).matches(in: defaults))
        }
        PersonalPhoneConsent.clear(in: defaults)
        XCTAssertFalse(consent(fields).matches(in: defaults))
        XCTAssertFalse(PersonalPhoneConsent.exists(in: defaults))
    }
}
