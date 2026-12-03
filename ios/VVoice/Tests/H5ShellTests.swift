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
    func testCameraKeepsSharingThroughImageDelivery() async throws {
        let environment = ProcessInfo.processInfo.environment
        let proofPort = environment["VVOICE_CAMERA_PROOF_PORT"]
        let candidatePort = environment["VVOICE_CAMERA_CANDIDATE_PORT"]
        let call: CallCoordinator
        // The optional real call is enabled only by the explicit simulator QA harness.
        if let candidatePort {
            let base = try XCTUnwrap(URL(string: "http://127.0.0.1:\(candidatePort)/voice/"))
            let store = BindingStore(service: "com.versa.vvoice.camera-proof.\(UUID().uuidString)")
            try store.save(StoredBinding(binding: VoiceBinding(testingBaseURL: base), cookie: "v_voice_access=fixture-cookie", nativeDialVersion: 1))
            call = CallCoordinator(api: VoiceAPI(store: store))
            addTeardownBlock { await call.end(); await MainActor.run { call.forget() } }
        } else {
            call = try await client()
            try await command("runtime-mode")
        }
        if candidatePort != nil {
            call.sceneChanged(.active)
            await call.refreshOptions()
        }
        call.model = try XCTUnwrap(VoiceModel(rawValue: candidatePort == nil ? "seedrealtime" : "gemini-4-live"))
        try await call.startOrContinue()
        let host = H5WebHost(call: call, onError: { XCTFail($0) })
        host.latest = H5Snapshot.make(call, visible: true)
        let web = host.makeWebView()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene); window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        window.rootViewController!.view.addSubview(web); web.frame = window.rootViewController!.view.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        defer { window.isHidden = true; previous?.makeKeyAndVisible(); host.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page) }
        try await until {
            guard host.ready else { return false }
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
            return try await web.evaluateJavaScript("!!document.querySelector('[aria-label=分享相机]')") as? Bool == true
        }
        _ = try await web.evaluateJavaScript("""
          const candidate = \(candidatePort != nil);
          const handler=window.webkit.messageHandlers.voice;
          const original=handler.postMessage.bind(handler);
          const card=document.createElement('canvas'); card.width=320; card.height=240;
          const ctx=card.getContext('2d'); ctx.fillStyle='#235fa2'; ctx.fillRect(0,0,320,240);
          ctx.fillStyle='#ffc266'; ctx.beginPath(); ctx.moveTo(45,125);ctx.lineTo(275,125);ctx.lineTo(230,177);ctx.lineTo(92,177);ctx.closePath();ctx.fill();
          ctx.fillStyle='#e47d3a';ctx.beginPath();ctx.moveTo(95,125);ctx.lineTo(177,57);ctx.lineTo(211,125);ctx.closePath();ctx.fill();
          const jpeg=card.toDataURL('image/jpeg');
          window.fixtureLayout=null; window.fixtureProactive=[];
          handler.postMessage=message=>{
            if(message.action==='cameraStart')return Promise.resolve({canFlip:true});
            if(message.action==='cameraFrame')return Promise.resolve({jpeg:jpeg.split(',')[1]});
            if(message.action==='cameraLayout'){window.fixtureLayout=message.payload;return Promise.resolve({layer:false});}
            if(message.action==='cameraStop')return Promise.resolve({});
            if(message.action==='uploadReference'&&!candidate)return Promise.resolve({direct:true});
            if(message.action==='service'&&message.payload.route==='page/proactive'){
              const {on}=message.payload.body;window.fixtureProactive.push(on);
              return candidate ? original(message) : Promise.resolve({on});
            }
            return original(message);
          };
          if(!candidate)new MutationObserver(()=>{
            for(const img of document.images)if(img.getAttribute('src')==='https://fixture.invalid/paper-boat.jpg')img.src=jpeg;
          }).observe(document.body,{childList:true,subtree:true});
          document.querySelector('[aria-label="分享相机"]').click();
          """)
        try await until { try await web.evaluateJavaScript("document.querySelector('.photo-camera')?.dataset.ready === 'true'") as? Bool == true }
        _ = try await web.evaluateJavaScript("document.querySelector('.camera-proactive').click()")
        try await until { try await web.evaluateJavaScript("document.querySelector('.camera-proactive')?.getAttribute('aria-pressed') === 'true'") as? Bool == true }
        func screenshot(_ phase: String) async throws {
            guard let proofPort else { return }
            // The recorder grabs CoreSimulator's composited screen after WebKit has painted
            // the verified state. Appending a UIKit snapshot can capture the previous layer.
            let snapshot = try await web.callAsyncJavaScript("""
              await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
              const status=document.querySelector('#status .status-text')?.textContent;
              const timer=document.querySelector('#status .status-time')?.textContent;
              const result=document.querySelector('.camera-result');
              const reader=document.querySelector('#contentReader');
              const rect=element=>{
                const {x,y,width,height}=element.getBoundingClientRect();return {x,y,width,height};
              };
              const controls=[...document.querySelectorAll('.camera-top button,.camera-top .camera-hint,.camera-result')]
                .filter(node=>node.getBoundingClientRect().width);
              return {width:innerWidth,height:innerHeight,status:status??null,timer:timer??null,result:result?.textContent??null,
                reader:reader.hidden?null:document.querySelector('#readerBody img')?.naturalWidth,
                mask:getComputedStyle(document.querySelector('.turns')??document.body).maskImage,
                geometry:controls.map(rect)};
              """,arguments:[:],contentWorld:.page)
            var payload = try XCTUnwrap(snapshot as? [String: Any]); payload["phase"] = phase
            var request = URLRequest(url: try XCTUnwrap(URL(string: "http://127.0.0.1:\(proofPort)/capture")))
            request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: payload)
            let (_,response) = try await URLSession.shared.data(for: request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode,200)
        }
        try await screenshot("before")
        if candidatePort != nil {
            _ = try await call.sendSupplement("请直接调用出图工具生成一张正方形原创插图：奶油白背景上有一条青绿色折纸小鱼和一个珊瑚红圆形，极简，不要文字。只做这一张静态图片。")
        } else {
            try await command("event", event:["type":"tool.call","callId":"draw-camera-fixture","name":"exec","activity":"image","stage":"生成图片"])
        }
        try await until {
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
            return try await web.evaluateJavaScript("document.querySelector('#status .status-text')?.textContent === '生成图片中' && document.querySelector('#status .status-time')?.textContent !== '0:00'") as? Bool == true
        }
        try await screenshot("during")
        if candidatePort == nil {
            try await command("event", event:["type":"backend.result","callId":"draw-camera-fixture","text":"![纸船](https://fixture.invalid/paper-boat.jpg)"])
            try await command("event", event:["type":"tool.result","callId":"draw-camera-fixture","name":"exec"])
        }
        try await until {
            host.update(H5Snapshot.make(call, visible: true), foreground: true)
            return try await web.evaluateJavaScript("Boolean(document.querySelector('.camera-result img')?.naturalWidth) && document.querySelector('#status')?.dataset.key !== 'task'") as? Bool == true
        }
        if candidatePort == nil {
            try await until { (try await stats()["acknowledgements"] as? [String])?.contains("draw-camera-fixture") == true }
        }
        let layout = try await web.evaluateJavaScript("""
          (()=>{const p=document.querySelector('.camera-proactive'),r=document.querySelector('.camera-result'),
            a=p.getBoundingClientRect(),b=r.getBoundingClientRect(),box=document.querySelector('.photo-camera').getBoundingClientRect();
            return p.getAttribute('aria-pressed')==='true' && a.bottom<b.top && b.bottom<=box.bottom
              && window.fixtureProactive.length===1 && window.fixtureLayout?.holes.some(h=>Math.abs(h[1]-b.top)<2);})()
          """) as? Bool
        XCTAssertEqual(layout, true, "The preview must leave room for both controls, while capture stays active")
        try await screenshot("after")
        if proofPort != nil {
            let original = web.frame
            web.autoresizingMask = []
            for (width,height) in [(375,667),(390,844),(430,932)] {
                web.frame = CGRect(x:0,y:0,width:width,height:height)
                try await until {
                    try await web.evaluateJavaScript("innerWidth===\(width) && innerHeight===\(height)") as? Bool == true
                }
                let separated = try await web.evaluateJavaScript("""
                  (()=>{const controls=[...document.querySelectorAll('.camera-top button,.camera-top .camera-hint,.camera-result')].map(el=>el.getBoundingClientRect()).filter(rect=>rect.width);
                    const box=document.querySelector('.photo-camera').getBoundingClientRect();
                    return controls.every((a,i)=>a.left>=box.left && a.right<=box.right && a.top>=box.top && a.bottom<=box.bottom
                      && controls.slice(i+1).every(b=>a.right<=b.left||b.right<=a.left||a.bottom<=b.top||b.bottom<=a.top));})()
                  """) as? Bool
                XCTAssertEqual(separated,true,"Camera controls must fit \(width)×\(height)")
                try await screenshot("size")
            }
            web.frame=original
        }
        _ = try await web.evaluateJavaScript("document.querySelector('.camera-result').click()")
        try await until {
            try await web.evaluateJavaScript("!document.getElementById('contentReader').hidden && Boolean(document.querySelector('#readerBody img')?.naturalWidth)") as? Bool == true
        }
        try await screenshot("opened")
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
