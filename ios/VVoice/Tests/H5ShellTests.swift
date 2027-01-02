import XCTest
import WebKit
import SwiftUI
import VVoiceCore
@testable import VVoice

@MainActor final class H5ShellTests: XCTestCase {
    private let base = VoiceFixture.base
    private func command(_ name: String, event: [String: Any]? = nil) async throws {
        var r = URLRequest(url: base.appendingPathComponent("fixture/command")); r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var value: [String: Any] = ["command":name]; if let event { value["event"] = event }
        r.httpBody = try JSONSerialization.data(withJSONObject: value); _ = try await URLSession.shared.data(for: r)
    }
    private func stats() async throws -> [String: Any] {
        let (bytes, _) = try await URLSession.shared.data(from: base.appendingPathComponent("fixture/state"))
        return try JSONSerialization.jsonObject(with: bytes) as! [String: Any]
    }
    private func client(coldFastDial: Bool = false) async throws -> CallCoordinator {
        try await command("reset")
        if coldFastDial { try await command("fast-mode"); try await command("production-models") }
        let store = BindingStore(service: "com.versa.vvoice.h5-tests.\(UUID().uuidString)")
        try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base.appendingPathComponent("voice/")), cookie: "v_voice_access=fixture-cookie", nativeDialVersion: coldFastDial ? 1 : nil))
        let previousModel = UserDefaults.standard.string(forKey: "voiceModel")
        let call = CallCoordinator(api: VoiceAPI(store: store)); call.model = .seeduplex
        if !coldFastDial { call.sceneChanged(.active) }
        addTeardownBlock { await call.end(); await MainActor.run { call.forget(); UserDefaults.standard.set(previousModel, forKey: "voiceModel") } }; return call
    }
    private func until(_ predicate: @MainActor () async throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline { if try await predicate() { return }; try await Task.sleep(for: .milliseconds(100)) }
        XCTFail("H5 shell condition timed out")
    }
    func testColdFastDialRefreshesCatalogAfterPageHangup() async throws {
        try await verifyColdFastDialCatalog(hiddenAtHangup: false)
    }
    func testColdFastDialDefersCatalogUntilPageVisible() async throws {
        try await verifyColdFastDialCatalog(hiddenAtHangup: true)
    }
    private func verifyColdFastDialCatalog(hiddenAtHangup: Bool) async throws {
        let call = try await client(coldFastDial: true)
        try await call.startOrContinue()
        let owner = call.presentationID
        XCTAssertTrue(call.modelOptions.isEmpty)
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds
        defer { window.isHidden = true; previous?.makeKeyAndVisible(); host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until {
            guard host.ready else { return false }
            return try await web.evaluateJavaScript("document.body.dataset.nativeReady") as? String == "true"
        }
        let connected = try await stats()
        XCTAssertEqual(connected["fastDials"] as? Int, 1)
        XCTAssertEqual(connected["statusRequests"] as? Int, 0, "Cold fast dialing must not gain an extra serial status request")
        if hiddenAtHangup {
            await call.end()
            host.update(H5Snapshot.make(call, visible: false), foreground: true)
            try await until { try await web.evaluateJavaScript("document.body.dataset.callState") as? String == "idle" }
            let hidden = try await stats()
            XCTAssertEqual(hidden["statusRequests"] as? Int, 0)
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
        } else {
            _ = try await web.evaluateJavaScript("document.getElementById('stop').click()")
        }
        try await until { try await web.evaluateJavaScript("document.getElementById('modelName')?.textContent") as? String == "豆包 SeedDuplex" }
        XCTAssertFalse(call.active)
        XCTAssertEqual(call.modelTitle, "豆包 SeedDuplex")
        XCTAssertFalse(call.modelOptions.contains { $0.id == "grok" })
        XCTAssertEqual(call.presentationID, owner)
        for _ in 0..<3 { host.update(H5Snapshot.make(call, visible: true), foreground: true) }
        try await Task.sleep(for: .milliseconds(400))
        let ended = try await stats()
        XCTAssertEqual(ended["statusRequests"] as? Int, 1, "Repeated idle snapshots must not create a refresh loop")
        XCTAssertEqual(ended["fastDials"] as? Int, 1, "Refreshing the catalog cannot dial a new call")
    }
    func testBridgeAndResourcesRejectExternalFramesAndAPIExpansion() {
        XCTAssertTrue(H5WebHost.trusted(URL(string: "vvoice-h5://app/index.html"), mainFrame: true))
        XCTAssertFalse(H5WebHost.trusted(URL(string: "https://example.invalid/index.html"), mainFrame: true))
        XCTAssertFalse(H5WebHost.trusted(URL(string: "vvoice-h5://app/index.html"), mainFrame: false))
        for link in ["tel:+862155550101", "sms:10086", "mailto:a@example.invalid", "https://uri.amap.com/navigation?to=1,2", "iosamap://path", "maps://?q=x"] {
            XCTAssertTrue(H5WebHost.outside(URL(string: link)), link)
        }
        for link in ["javascript:alert(1)", "file:///etc/hosts", "data:text/html,x", "about:blank", "vvoice-h5://app/index.html", "https://user:pass@example.invalid/"] {
            XCTAssertFalse(H5WebHost.outside(URL(string: link)), link)
        }
        XCTAssertNil(H5ResourceScheme.resourcePath(URL(string: "vvoice-h5://app/%2e%2e/secrets")!))
        XCTAssertNil(H5ResourceScheme.resourcePath(URL(string: "vvoice-h5://outside/index.html")!))
    }
    func testWebCanSelectANewServiceModelUsingExistingTransportAndRejectsUnknownTransport() async throws {
        let call = try await client()
        await call.refreshOptions()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        _ = try await host.command("model", payload: ["id":"future-relay-model"], owner: call.presentationID)
        XCTAssertEqual(call.model.rawValue, "future-relay-model")
        XCTAssertEqual(call.modelTitle, "服务新模型")
        do {
            _ = try await host.command("model", payload: ["id":"unsupported-transport"], owner: call.presentationID)
            XCTFail("A new transport requires a native implementation")
        } catch { }
        let capabilities = H5Snapshot.make(call, visible: true)["capabilities"] as? [String: Any]
        XCTAssertEqual(capabilities?["runtimeVersion"] as? Int, 1)
        try await call.startOrContinue()
        let request = try await stats()["lastSessionRequest"] as? [String: Any]
        XCTAssertEqual(request?["model"] as? String, "future-relay-model")
        XCTAssertEqual(request?["nativeRuntimeVersion"] as? Int, 1)
        await call.end()
    }
    func testSnapshotNeverExposesCredentialsAndStaleControlsCannotEndNewCall() async throws {
        let call = try await client()
        let json = try JSONSerialization.data(withJSONObject: H5Snapshot.make(call, visible: true))
        let text = String(decoding: json, as: UTF8.self)
        XCTAssertFalse(text.contains("fixture-cookie")); XCTAssertFalse(text.contains("relayTicket")); XCTAssertFalse(text.contains("access="))
        let host = H5WebHost(call: call, onError: { _ in })
        try await call.startOrContinue()
        do { _ = try await host.command("end", payload: [:], owner: "retired-call"); XCTFail("A stale page cannot end a new owner") } catch {}
        XCTAssertTrue(call.active)
        host.latest = H5Snapshot.make(call, visible: true)
        _ = try await host.command("avatarDisplayed", payload: ["pictureID":"reaction-2"], owner: call.presentationID)
        XCTAssertEqual(call.activityState.island.reactionID, "reaction-2")
        _ = try await host.command("avatarDisplayed", payload: ["pictureID":"reaction-10"], owner: call.presentationID)
        XCTAssertEqual(call.avatar.pictureID, "reaction-10")
        XCTAssertEqual(call.activityState.island.reactionID, "reaction-10")
        do { _ = try await host.command("avatarDisplayed", payload: ["pictureID":"../../secret"], owner: call.presentationID); XCTFail("Only known poses") } catch {}
        host.latest = H5Snapshot.make(call, visible: false)
        do { _ = try await host.command("avatarDisplayed", payload: ["pictureID":"reaction-6"], owner: call.presentationID); XCTFail("Covered page cannot publish Reaction") } catch {}
        XCTAssertEqual(call.activityState.island.reactionID, "reaction-10")
        do { _ = try await host.command("session", payload: [:], owner: call.presentationID); XCTFail("No arbitrary API bridge") } catch {}
        XCTAssertTrue(call.active)
        await call.end()
    }
    func testOriginalComparisonPageLoadsSamplesThroughNativeReadOnlyRoute() async throws {
        let call = try await client()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds
        defer { window.isHidden = true; previous?.makeKeyAndVisible(); host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until { host.ready }
        web.load(URLRequest(url: URL(string: "vvoice-h5://app/compare")!))
        try await until { try await web.evaluateJavaScript("document.querySelectorAll('#realtime .card').length") as? Int == 1 }
        let title = try await web.evaluateJavaScript("document.querySelector('#realtime .card h3').textContent") as? String
        XCTAssertEqual(title, "自然表达")
        _ = try await web.evaluateJavaScript("document.getElementById('blind').click()")
        let blind = try await web.evaluateJavaScript("document.querySelector('#realtime .card h3').textContent") as? String
        XCTAssertEqual(blind, "试听 A")
        XCTAssertFalse(call.active)
        let snapshot = try await stats(); XCTAssertEqual(snapshot["sessions"] as? Int, 0)
    }
    func testAvatarTransportRevisionContinuesAcrossWebPageReload() async throws {
        let call = try await client(); try await call.startOrContinue()
        let body: [String: Any] = ["revision":1,"turns":[["role":"user","text":"本地语义测试"]]]
        let first = try await call.h5Cosmetic("avatar", body: body, owner: call.presentationID)
        let reloaded = try await call.h5Cosmetic("avatar", body: body, owner: call.presentationID)
        XCTAssertEqual(first["revision"] as? Int, 1)
        XCTAssertEqual(reloaded["revision"] as? Int, 1, "The H5 renderer must receive its requested revision after a reload")
        let requests = try await stats()["avatarRequests"] as? [[String: Any]] ?? []
        XCTAssertEqual(requests.compactMap { $0["revision"] as? Int }, [1,2])
        await call.end()
    }
    func testOriginalH5RendersSpeakersAndReportWhileNativeCaptureSurvivesReload() async throws {
        try await verifySpeakersReportAndReload(runtime: false)
    }
    func testExpiredDocumentNoticeDoesNotCarryIntoNextCall() async throws {
        let call = try await client(); try await call.startOrContinue()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds
        defer { window.isHidden = true; previous?.makeKeyAndVisible(); host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until { host.ready }
        host.openDocument("expired-document-fixture")
        try await until { try await web.evaluateJavaScript("document.body.innerText.includes('这份内容已清除')") as? Bool == true }
        await call.end(); try await call.startOrContinue()
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.body.dataset.nativeOwner") as? String == call.presentationID }
        let text = try await web.evaluateJavaScript("document.body.innerText") as? String ?? ""
        XCTAssertFalse(text.contains("这份内容已清除"), "A previous call's missing document must not taint a fresh call")
        // A late failure from the old owner must not repaint the new call.
        _ = try await web.evaluateJavaScript("""
          window.__originalVoicePost = window.webkit.messageHandlers.voice.postMessage.bind(window.webkit.messageHandlers.voice);
          window.webkit.messageHandlers.voice.postMessage = message => message.action === 'document'
            ? new Promise((resolve,reject) => { window.__rejectOldDocument = () => reject(new Error('expired')); })
            : window.__originalVoicePost(message);
          window.VVoiceH5.openDocument('late-expired-document');
          """)
        try await until { try await web.evaluateJavaScript("typeof window.__rejectOldDocument === 'function'") as? Bool == true }
        await call.end(); try await call.startOrContinue()
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.body.dataset.nativeOwner") as? String == call.presentationID }
        _ = try await web.evaluateJavaScript("window.__rejectOldDocument(); window.webkit.messageHandlers.voice.postMessage = window.__originalVoicePost; void 0")
        try await Task.sleep(for: .milliseconds(100))
        let afterLateFailure = try await web.evaluateJavaScript("document.body.innerText") as? String ?? ""
        XCTAssertFalse(afterLateFailure.contains("这份内容已清除"), "A late old-owner failure must not repaint the new call")
        await call.end()
    }
    func testGeneratedMediaOpensLargeAndStaysInConversation() async throws {
        let call = try await client()
        try await call.startOrContinue()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds; web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        defer { window.isHidden = true; previous?.makeKeyAndVisible() }
        defer { host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until { host.ready }
        try await command("media-result")
        try await until { !call.documents.isEmpty }
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.querySelector('#readerBody img') !== null") as? Bool == true }
        _ = try await web.evaluateJavaScript("document.getElementById('readerBack').click()")
        try await until { try await web.evaluateJavaScript("document.getElementById('contentReader').hidden") as? Bool == true }
        let inline = try await web.evaluateJavaScript("document.querySelector('.turn .inline-media img') !== null") as? Bool
        XCTAssertEqual(inline, true, "The image must stay in the conversation after the reader closes")
        host.openDocument("fixture-media")
        try await until { try await web.evaluateJavaScript("document.querySelector('#readerBody img') !== null") as? Bool == true }
        XCTAssertTrue(call.active)
    }
    func testOwnerXScreenReceipts() async throws {
        let call = try await client()
        try await until { !call.modelOptions.isEmpty }
        try await command("x-mode")
        await call.refreshOptions()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web)
        web.frame = window.rootViewController!.view.bounds
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
            host.dispose()
            web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page)
        }
        try await until { host.ready }
        try await until { call.model.rawValue == "ultra" }
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.getElementById('modelName')?.textContent") as? String == "Ultra" }
        _ = try await web.evaluateJavaScript("document.getElementById('modelTrigger').click()")
        let option = "[...document.querySelectorAll('#modelMenu button')].find(b=>b.textContent==='X' && !b.disabled)"
        try await until { try await web.evaluateJavaScript("!!"+option) as? Bool == true }
        _ = try await web.evaluateJavaScript(option+".click()")
        try await until { call.model.rawValue == "x" }
        try await call.startOrContinue()
        let dial = try await stats()
        XCTAssertEqual((dial["lastSessionRequest"] as? [String: Any])?["model"] as? String, "x")
        XCTAssertEqual(call.nativeRuntimeVersion, 1)
        for (index, id) in ["ix-open", "ix-click"].enumerated() {
            try await command("event", event: ["type":"board.signal","callId":id,"stage":index == 0 ? "open" : "click"])
            try await until { call.tasks.contains { $0.id == id } }
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
            try await until { ((try await self.stats())["xReceipts"] as? [[String:Any]])?.count == index + 1 }
            let state = try await stats()
            let result = try XCTUnwrap((state["xReceipts"] as? [[String:Any]])?.last)
            XCTAssertEqual(result["id"] as? String, id)
            XCTAssertEqual(result["shown"] as? Bool, true, String(describing: result))
            XCTAssertEqual(result["buttons"] as? [String], ["开始"])
            let text = try XCTUnwrap(result["text"] as? String)
            XCTAssertTrue(text.contains("null"), text) // opaque frame, no parent DOM
            XCTAssertTrue(text.hasSuffix(index == 0 ? "10" : "9"), text)
            try await command("event", event: ["type":"board.signal","callId":id,"stage":"end"])
            try await until { !call.tasks.contains { $0.id == id } }
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
        }
        await call.end()
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { call.model.rawValue == "ultra" }
    }
    func testUltraRoom() async throws {
        let call = try await client()
        try await until { !call.modelOptions.isEmpty }
        try await command("runtime-mode")
        await call.refreshOptions()
        call.model = try XCTUnwrap(call.modelOptions.first { $0.id == "ultra" }?.nativeModel)
        try await call.startOrContinue()
        let dial = try await stats()
        XCTAssertEqual((dial["lastSessionRequest"] as? [String: Any])?["model"] as? String, "ultra")
        XCTAssertEqual(call.nativeRuntimeVersion, 1)
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web)
        web.frame = window.rootViewController!.view.bounds
        defer {
            window.isHidden = true
            previous?.makeKeyAndVisible()
            host.dispose()
            web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page)
        }
        try await until { host.ready }
        func state(_ kind: String, _ fields: [String:Any]) async throws {
            try await command("event", event: fields.merging(["type":"listening.state","kind":kind]) { _, new in new })
        }
        try await state("room", ["reference":"waiting"])
        try await command("event", event:["type":"transcript","role":"user","text":"一起散步吧。好呀。","turnId":"split","final":true])
        try await state("participant", ["turnId":"split","person":1,"spans":[["person":1,"end":6],["person":2,"end":9]]])
        try await state("room", ["reference":"matched","person":1])
        try await command("event", event:["type":"transcript","role":"user","text":"把窗户关一下。","turnId":"aside","final":true])
        try await state("participant", ["turnId":"aside","person":2])
        try await state("turn", ["turnId":"aside","reason":"context"])
        try await until { call.conversation.turns.last?.listenOnly == true }
        XCTAssertEqual(call.conversation.turns.filter { $0.role == "user" }.map(\.text), ["一起散步吧。","好呀。","把窗户关一下。"])
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        let labels = "[...document.querySelectorAll('.turn.user .turn-who')].map(x=>x.textContent).join('|')"
        try await until { try await web.evaluateJavaScript(labels) as? String == "你|说话人 B|说话人 B · 仅倾听" }
        let group = "document.querySelector('.fold-label')"
        try await until { try await web.evaluateJavaScript("\(group)?.textContent.trim()") as? String == "已收起 1 句" }
        let folded = try await web.evaluateJavaScript(labels) as? String
        XCTAssertEqual(folded, "你|说话人 B")
        _ = try await web.evaluateJavaScript("\(group).click()")
        try await until { try await web.evaluateJavaScript(labels) as? String == "你|说话人 B|说话人 B · 仅倾听" }
        _ = try await web.evaluateJavaScript("\(group).click()")
        let status = try await web.evaluateJavaScript("document.querySelector('.ear-state')?.textContent") as? String
        XCTAssertEqual(status, "2 条声线")
        _ = try await web.evaluateJavaScript("document.querySelector('.ear-toggle').click()")
        try await until { try await web.evaluateJavaScript("document.querySelector('.ear-panel')?.textContent.includes('当前记录中 1 句')") as? Bool == true }
        try await state("used", ["turnId":"aside"])
        try await until { call.conversation.turns.last?.listenOnly == false }
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript(labels) as? String == "你|说话人 B|说话人 B" }
        XCTAssertTrue(call.active)
    }
    func testServiceProjectedH5RendersSpeakersAndReportWhileCaptureSurvivesReload() async throws {
        try await verifySpeakersReportAndReload(runtime: true)
    }
    private func verifySpeakersReportAndReload(runtime: Bool) async throws {
        let call = try await client(); try await command("speaker-mode")
        if runtime { try await command("runtime-mode") }
        try await call.startOrContinue()
        XCTAssertEqual(call.nativeRuntimeVersion, runtime ? 1 : nil)
        let before = try await stats()["inputBytes"] as? Int ?? 0
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds; web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        defer { window.isHidden = true; previous?.makeKeyAndVisible() }
        defer { host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until { host.ready }
        _ = try await web.evaluateJavaScript("document.getElementById('mute').click()")
        try await until { call.muted }
        _ = try await web.evaluateJavaScript("document.getElementById('mute').click()")
        try await until { !call.muted }
        try await command("speakers-demo")
        // The second utterance arrives before its speaker decision; snapshot both together.
        try await until { call.conversation.current.filter { $0.role == "user" }.count == 2 && call.conversation.current.last?.listenOnly == true }
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.querySelectorAll('.turn.user').length") as? Int == 2 }
        let speakers = try await web.evaluateJavaScript("[...document.querySelectorAll('.turn.user .turn-who')].map(x=>x.textContent).join('|')") as? String ?? ""
        XCTAssertTrue(speakers.contains("天懿")); XCTAssertTrue(speakers.contains("小林")); XCTAssertTrue(speakers.contains("仅倾听"))
        try await command("report")
        try await until { !call.documents.isEmpty }
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.querySelector('#readerBody table') !== null") as? Bool == true }
        let readerTop = try await web.evaluateJavaScript("document.getElementById('readerBack').getBoundingClientRect().top") as? Double ?? 0
        XCTAssertGreaterThanOrEqual(readerTop, Double(web.safeAreaInsets.top) - 1, "Reader navigation must clear the system status bar")
        XCTAssertTrue(call.active)
        host.update(H5Snapshot.make(call, visible: false), foreground: false)
        try await Task.sleep(for: .milliseconds(800))
        let background = try await stats()["inputBytes"] as? Int ?? 0
        XCTAssertGreaterThan(background, before + 1920)
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        host.reload(); host.openDocument("fixture-plan"); try await until { host.ready }
        try await until { try await web.evaluateJavaScript("document.querySelector('#readerBody table') !== null") as? Bool == true }
        let count = try await stats()["sessions"] as? Int
        XCTAssertEqual(count, 1)
        XCTAssertTrue(call.active)
        let reloaded = try await stats()["inputBytes"] as? Int ?? 0
        XCTAssertGreaterThan(reloaded, background)
        await call.end()
    }
    func testStreamingRelayKeepsOneParagraphAndCompletionKeepsChronology() async throws {
        let call = try await client(); try await call.startOrContinue()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds
        defer { window.isHidden = true; previous?.makeKeyAndVisible(); host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until { host.ready && call.phase == .listening }
        try await command("event", event: ["type":"transcript", "role":"user", "text":"请连续说一段话", "final":true])
        try await until { call.conversation.turns.last?.text == "请连续说一段话" }
        var expected = ""
        for (index, piece) in ["你好", "，我们", "可以", "从这里", "继续聊。"].enumerated() {
            expected += piece
            try await command("event", event: ["type":"transcript", "role":"assistant", "text":piece, "final":false])
            try await until { call.conversation.turns.last?.text == expected }
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
            try await until { try await web.evaluateJavaScript("document.querySelector('.turns.now .assistant .turn-text')?.textContent") as? String == expected }
            if index == 0 { _ = try await web.evaluateJavaScript("void (window.captionNode = document.querySelector('.turns.now .assistant'))") }
            let count = try await web.evaluateJavaScript("document.querySelectorAll('.turns.now .assistant').length") as? Int
            let retained = try await web.evaluateJavaScript("window.captionNode === document.querySelector('.turns.now .assistant')") as? Bool
            XCTAssertEqual(count, 1); XCTAssertEqual(retained, true)
        }
        try await command("event", event: ["type":"transcript", "role":"assistant", "text":expected, "final":true])
        try await until { call.conversation.turns.last?.complete == true }
        host.update(H5Snapshot.make(call, visible: true), foreground: true)
        try await until { try await web.evaluateJavaScript("document.querySelector('.turns.now .assistant')?.dataset.streaming") as? String == "false" }
        var snapshot = H5Snapshot.make(call, visible: true)
        snapshot["transcript"] = ["history":[["key":"answer", "role":"assistant", "speaker":"V", "text":"答案保持在问题后面。", "complete":true, "at":2]], "current":[["key":"question", "role":"user", "speaker":"你", "text":"问题还在转写", "complete":false, "at":1]]]
        host.update(snapshot, foreground: true)
        try await until { try await web.evaluateJavaScript("[...document.querySelectorAll('.turns.now .turn')].map(e=>e.dataset.key).join(',')") as? String == "question,answer" }
        await call.end()
    }

}

@MainActor final class VoiceSceneTests: XCTestCase {
    private let ultra = VoiceModelOption(id: "ultra", title: "Ultra", available: true, nativeTransport: "gateway-relay")
    private func catalogue() -> [String:Any] {
        var assets = [String:Any]()
        let hash = String(repeating:"a", count:64)
        for name in ["room.mjs","room.css","portal.mjs","speech.mjs","still.webp","near.webp","wide.webp","horizon.webp","dawn.webp","iris.webp"] {
            assets[name] = ["length":123, "sha256":hash]
        }
        for name in ["body.br","face.br","voice.br","outfit.br"] {
            assets[name] = ["length":VoiceSceneCatalog.stride+25, "sha256":hash, "pieces":[hash,hash]]
        }
        return ["version":1, "model":"ultra", "journal":true, "assets":assets]
    }
    func testSceneRequiresAnEligibleUltraAndCompleteCatalogue() throws {
        var raw = catalogue()
        XCTAssertNil(VoiceSceneCatalog.read(nil,models:[ultra]))
        XCTAssertNil(VoiceSceneCatalog.read(raw,models:[]))
        let other = VoiceModelOption(id:"x",title:"X",available:true,nativeTransport:"gateway-relay")
        let unavailable = VoiceModelOption(id:"ultra",title:"Ultra",available:false,nativeTransport:"gateway-relay")
        XCTAssertNil(VoiceSceneCatalog.read(raw,models:[other,unavailable]))
        XCTAssertNotNil(VoiceSceneCatalog.read(raw,models:[ultra]))
        raw["model"]="x"
        XCTAssertNil(VoiceSceneCatalog.read(raw,models:[other,ultra]))
        raw["model"]="ultra"
        var files = try XCTUnwrap(raw["assets"] as? [String:Any])
        files["body.br"]=["length":1,"sha256":String(repeating:"a",count:64)]
        raw["assets"]=files
        XCTAssertNil(VoiceSceneCatalog.read(raw,models:[ultra]))
        files["body.br"]=nil
        raw["assets"]=files
        XCTAssertNil(VoiceSceneCatalog.read(raw,models:[ultra]))
    }
    func testSceneCanReadOnlyNamedFilesAndValidChunks() throws {
        let list = try XCTUnwrap(VoiceSceneCatalog.read(catalogue(),models:[ultra]))
        let base = "vvoice-h5://app/api/glimmer/"
        let part = try XCTUnwrap(list.item(URL(string:base+"voice.br?try=1&piece=1")!))
        XCTAssertEqual(part.bytes,25)
        XCTAssertEqual(part.piece,1)
        XCTAssertEqual(list.item(URL(string:base+"room.mjs?retry=2")!)?.mime,"text/javascript")
        for candidate in ["profile.json","body.br?phone=test","body.br?piece=2","face.br?piece=-1",
                          "body.br?piece=0&piece=0","room.css?piece=0","%62ody.br","foo/body.br","face.br#fragment"] {
            XCTAssertNil(list.item(URL(string:base+candidate)!),candidate)
        }
        XCTAssertNil(list.item(URL(string:"https://app/api/glimmer/room.mjs")!))
        XCTAssertNil(list.item(URL(string:"vvoice-h5://other/api/glimmer/room.mjs")!))
    }
    func testPlaybackFollowsAudibleCursorAndNeverReplaysDiscardedSpeech() throws {
        var visual=PlaybackObservation()
        visual.skipCue(3360)
        visual.append(Data([1,2,3,4,5,6,7,8]))
        let first=visual.read(queued:4,position:3361,playing:true)
        XCTAssertEqual(first["played"] as? Int,1)
        XCTAssertEqual(first["offset"] as? Int,0)
        XCTAssertEqual(first["pcm"] as? String,Data([1,2,3,4,5,6,7,8]).base64EncodedString())
        let hold=visual.read(queued:4,position:nil,playing:false)
        XCTAssertEqual(hold["played"] as? Int,1)
        XCTAssertEqual(hold["playing"] as? Bool,false)
        XCTAssertNil(hold["pcm"])
        visual.finish()
        let done=visual.read(queued:0,position:nil,playing:false)
        XCTAssertEqual(done["played"] as? Int,4)
        XCTAssertEqual(done["tail"] as? Bool,true)
        visual.append(Data([9,10]))
        visual.clear()
        let cut=visual.read(queued:0,position:nil,playing:false)
        XCTAssertNil(cut["pcm"])
        XCTAssertEqual(cut["played"] as? Int,0)
        XCTAssertEqual(cut["epoch"] as? Int,1)
        XCTAssertEqual(cut["tail"] as? Bool,false)
    }
    func testSleepingPageHasBoundedOneSecondMailbox() throws {
        var visual=PlaybackObservation()
        visual.append(Data(repeating:1,count:120_000))
        visual.append(Data(repeating:2,count:240))
        let latest=visual.read(queued:12_000,position:nil,playing:true)
        let base64=try XCTUnwrap(latest["pcm"] as? String)
        XCTAssertEqual(Data(base64Encoded:base64)?.count,48_000)
        XCTAssertEqual(latest["offset"] as? Int,36_120)
        XCTAssertEqual(latest["played"] as? Int,48_120)
    }
    func testOnlyTheSameVisibleVisitCanFinishMicrophoneConsent() {
        let store = BindingStore(service:"com.versa.vvoice.scene-tests.\(UUID().uuidString)")
        let call = CallCoordinator(api:VoiceAPI(store:store))
        call.immersivePage = true
        let first = call.sceneVisit
        call.sceneChanged(.inactive)
        XCTAssertEqual(first,call.sceneVisit)
        call.sceneChanged(.background)
        XCTAssertNotEqual(first,call.sceneVisit)
        let second = call.sceneVisit
        call.sceneNeedsMicrophone = true
        call.immersivePage = false
        XCTAssertNotEqual(second,call.sceneVisit)
        XCTAssertFalse(call.sceneNeedsMicrophone)
    }
    func testOrdinaryPageHasNoScenePlaybackOrJournal() async throws {
        let store = BindingStore(service:"com.versa.vvoice.scene-tests.\(UUID().uuidString)")
        let call = CallCoordinator(api:VoiceAPI(store:store))
        XCTAssertThrowsError(try call.scenePlayback(owner:call.presentationID))
        let snapshot = H5Snapshot.make(call,visible:true)
        XCTAssertEqual((snapshot["scene"] as? [String:Any])?.count,0)
        do {
            _ = try await call.pageRequest("page/studio-events",body:["erase":true],owner:call.presentationID)
            XCTFail("An idle page must not have access to any journal")
        } catch is CancellationError {}
    }
}
