import XCTest
@testable import PokiCore

final class VoiceForegroundTests: XCTestCase {
    func testForegroundOnlyShortensPendingBackoffNeverRestartsAfterStop() async throws {
        let (core, _, host) = makeCore()
        defer { withExtendedLifetime(host) {} }
        let factory = FakeSockets()
        core.resumeVoiceRelay()
        XCTAssertNil(core.relay)
        core.start(relay: testRelay, socketFactory: factory)
        defer { core.stop() }
        let connected = await eventually { factory.sockets.value.count == 1 }
        XCTAssertTrue(connected)
        let socket = try XCTUnwrap(factory.sockets.value.first)
        core.resumeVoiceRelay()
        XCTAssertEqual(factory.sockets.value.count, 1)
        socket.close(code: 1006, reason: "offline")
        let waiting = await eventually { core.relay?.voiceRetry.value != nil }
        XCTAssertTrue(waiting)
        let delay = try XCTUnwrap(core.relay?.voiceRetry.value)
        core.resumeVoiceRelay()
        XCTAssertTrue(delay.isCancelled)
        let resumed = await eventually { factory.sockets.value.count == 2 }
        XCTAssertTrue(resumed)
        core.stop()
        core.resumeVoiceRelay()
        XCTAssertNil(core.relay)
        XCTAssertEqual(factory.sockets.value.count, 2)
    }
}

final class VoiceReadBudgetTests: XCTestCase {
    final class Capture: HTTPTransport, @unchecked Sendable {
        let wda = FakeWDA()
        let deadlines = LockedBox<[Double]>([])
        func send(method: String, url: URL, body: Data?, timeout: Double) async throws -> (status: Int, body: Data) {
            if method == "POST", url.path.hasSuffix("/appium/settings") {
                deadlines.update { $0.append(timeout) }
            }
            return try await wda.send(method: method, url: url, body: body, timeout: timeout)
        }
    }
    func testShortReadsReserveTimeForTheScreenAndKeepTheNormalSessionTimeout() async throws {
        for (remaining, maximum) in [(2.1, 0.2), (7.0, 2.0)] {
            let probe = Capture()
            let runner = Runner(url: try XCTUnwrap(URL(string: "http://127.0.0.1:8100")), transport: probe)
            _ = try await runner.session()
            XCTAssertEqual(probe.deadlines.value, [2])
            runner.nextLimits.value = .light
            let read = await runner.read(timeout: 1, callEnds: now() + remaining)
            XCTAssertEqual(probe.deadlines.value, [2, maximum])
            XCTAssertEqual(runner.limits.value, .light)
            XCTAssertEqual(read.foreground?.bundleID, "com.apple.Preferences")
            XCTAssertFalse(read.elements.isEmpty)
        }
    }
}

#if os(macOS)
final class VoiceKeypadTests: XCTestCase {
    final class Driver: DirectAutomationTransport, @unchecked Sendable {
        let wda = FakeWDA()
        let screen = ScreenSize(width: 402, height: 874)
        let png = PictureSketchTests.png { _ in }
        let sent = LockedBox<[[JSON]]>([])
        let reads = LockedBox(0)
        let holdsARequest = false
        let confirmsLaunchInFront = true
        let altered = LockedBox(0)
        let keys: [Element] = ["全部清除", "除", "7", "8", "9", "乘", "4", "5", "6", "减", "1", "2", "3", "加", "0", "等于"].enumerated().map { index, label in
            let frame = Rect(x: Double(index%4 * 94 + 12), y: Double(420 + index/4 * 92), width: 81, height: 81)
            return Element(type: "Button", label: label, value: nil, identifier: label, frame: frame, depth: 1, node: index+1, end: index+1)
        }
        func fetchDirectTree(timeout: Double) async throws -> DirectTreeResult {
            let turn = reads.update { $0 += 1; return $0 }
            var elements = keys
            var app = VoiceKeypad.bundle
            switch altered.value {
            case 1 where turn > 1: app = "com.apple.Preferences"
            case 2 where !sent.value.isEmpty:
                elements.append(Element(type: "Alert", label: "Allow", value: nil, identifier: nil, frame: keys[2].frame, depth: 0))
            case 3 where !sent.value.isEmpty: elements[10].frame.y -= 1
            default: break
            }
            return DirectTreeResult(elements: elements, foreground: Foreground(bundleID: app), screenSize: screen)
        }
        func fetchDirectScreenshot(timeout: Double) async throws -> DirectScreenCapture { DirectScreenCapture(data: png) }
        func fetchDirectScreenSize(timeout: Double) async throws -> ScreenSize { screen }
        func fetchDirectLocked(timeout: Double) async throws -> Bool { false }
        func send(method: String, url: URL, body: Data?, timeout: Double) async throws -> (status: Int, body: Data) {
            if method == "POST", url.path.hasSuffix("/actions"), let body, let sources = try JSON.parse(body)["actions"]?.array {
                sent.update { $0.append(sources) }
                if altered.value == 4 { throw TransportError.timedOut }
                return (200, Data(#"{"value":null}"#.utf8))
            }
            return try await wda.send(method: method, url: url, body: body, timeout: timeout)
        }
    }
    func core(_ driver: Driver) async -> PokiCore {
        let host = FakeHost()
        host.state.value = .automationReady(revision: 12)
        let config = CoreConfig(approvalWait: 0, toolDeadline: 10, actionCap: 3, readTimeout: 1, busyWait: 0.2, treeFormat: "json", humanize: false)
        let core = PokiCore(config: config, host: host, transport: driver)
        let result = await core.call("look", ["full":true], session:"local", local:true)
        XCTAssertFalse(result.isError)
        return core
    }
    func actions(_ core: PokiCore) throws -> [JSON] {
        try ["全部清除","3","2","6","乘","1","7","加","9","等于"].map { name in
            let pair = try XCTUnwrap(core.computer.refs.first { $0.value.label == name })
            return ["tap": .number(Double(pair.key))]
        }
    }
    func testBoundedGroups() async throws {
        let driver = Driver()
        let core = await core(driver)
        let keys = try actions(core)
        let result = await VoiceKeypad.$enabled.withValue(true) {
            await core.call("do", ["actions":.array(keys),"intent":"Calculator timing check","full":true], session:"local", local:true)
        }
        XCTAssertFalse(result.isError, result.text)
        XCTAssertEqual(driver.sent.value.map(\.count), [4,4,2], result.text)
        for source in driver.sent.value {
            for (i, finger) in source.enumerated() {
                let steps = try XCTUnwrap(finger["actions"]?.array)
                XCTAssertEqual(steps[0]["duration"]?.int, i*100)
                XCTAssertEqual(steps[2]["duration"]?.int, 45)
                XCTAssertEqual(steps[3]["type"]?.string, "pointerUp")
            }
        }
    }
    func testRejectOtherAppsCoordinatesAndOverlays() async throws {
        let driver = Driver()
        let core = await core(driver)
        let keys = try actions(core)
        let fg = Foreground(bundleID: VoiceKeypad.bundle)
        let controls = try XCTUnwrap(VoiceKeypad.controls(driver.keys, front: fg, screen: driver.screen))
        XCTAssertNil(VoiceKeypad.plan([["tap":[50,80]]] + keys, refs: core.computer.refs, controls: controls))
        XCTAssertNil(VoiceKeypad.plan([["tap":1,"key":"return"]] + keys, refs: core.computer.refs, controls: controls))
        XCTAssertNil(VoiceKeypad.plan(keys.reversed(), refs: core.computer.refs, controls: controls))
        XCTAssertNil(VoiceKeypad.controls(driver.keys, front: Foreground(bundleID:"com.apple.Preferences"), screen: driver.screen))
        for type in ["SecureTextField","Keyboard","Sheet","Alert","Button"] {
            let overlay = Element(type:type, label:"Delete", value:nil, identifier:nil, frame:driver.keys[1].frame, depth:0)
            XCTAssertNil(VoiceKeypad.controls(driver.keys+[overlay], front:fg, screen:driver.screen))
        }
        let denied = await core.computer.voiceKeypadRun(keys, until:now()+5, onActionSucceeded:nil)
        XCTAssertNil(denied)
        XCTAssertTrue(driver.sent.value.isEmpty)
    }
    func testStopsWithoutReplayOnChangeOrLostReceipt() async throws {
        for fault in 1...4 {
            let driver = Driver()
            let core = await core(driver)
            let keys = try actions(core)
            driver.reads.value = 0
            driver.altered.value = fault
            let result = await VoiceKeypad.$enabled.withValue(true) {
                await core.computer.voiceKeypadRun(keys, until:now()+5, onActionSucceeded:nil)
            }
            XCTAssertNotNil(result?.error)
            XCTAssertEqual(driver.sent.value.count, fault == 1 ? 0 : 1, "fault \(fault)")
        }
    }

    func testCancellationStopsAtTheFirstGroupBoundary() async throws {
        for cancelledBeforeInput in [true, false] {
            let driver = Driver()
            let core = await core(driver)
            let keys = try actions(core)
            let cancel = PhoneOperationCancellation()
            if cancelledBeforeInput { cancel.cancel() }
            let result = await PhoneOperationCancellation.$current.withValue(cancel) {
                await VoiceKeypad.$enabled.withValue(true) {
                    await core.computer.voiceKeypadRun(keys, until: now()+5) { _, _, _ in
                        // The current group has already been delivered. The next must never start.
                        cancel.cancel()
                    }
                }
            }
            XCTAssertNotNil(result?.error)
            XCTAssertEqual(driver.sent.value.map(\.count), cancelledBeforeInput ? [] : [4])
            XCTAssertEqual(result?.did.count, cancelledBeforeInput ? 0 : 4)
        }
    }

    func testExpiredBudgetAndNonBatchLengthsNeverDispatch() async throws {
        let driver = Driver()
        let core = await core(driver)
        let keys = try actions(core)
        let controls = try XCTUnwrap(VoiceKeypad.controls(driver.keys, front: Foreground(bundleID: VoiceKeypad.bundle),
                                                         screen: driver.screen))
        for count in [0, 1, 25] {
            XCTAssertNil(VoiceKeypad.plan(Array(repeating: keys[1], count: count), refs: core.computer.refs, controls: controls))
        }
        let result = await VoiceKeypad.$enabled.withValue(true) {
            await core.computer.voiceKeypadRun(keys, until: now()-1, onActionSucceeded: nil)
        }
        XCTAssertNotNil(result?.error)
        XCTAssertTrue(driver.sent.value.isEmpty)
    }
}
#endif
