import SwiftUI
import WebKit
import AVFoundation
import VVoiceCore

private enum H5Sheet: String, Identifiable { case settings; var id: String { rawValue } }

struct H5CallView: View {
    @Bindable var call: CallCoordinator
    @State private var sheet: H5Sheet?
    @State private var host: H5WebHost?
    @State private var error = ""
    @State private var pendingDestination: CallDestination?
    @State private var reading = false
    @State private var bindingLink = ""
    @Environment(\.scenePhase) private var scene
    @Environment(\.openURL) private var openURL
    var body: some View {
        let snapshot = H5Snapshot.make(call, visible: scene == .active && sheet == nil && !reading)
        ZStack(alignment: .topTrailing) {
            H5WebSurface(call: call, snapshot: snapshot, foreground: scene == .active, onHost: { value in
                host = value
                if let pendingDestination { self.pendingDestination = nil; navigate(pendingDestination, host: value) }
            }, onError: { error = $0 }, onReading: { reading = $0 })
                .ignoresSafeArea()
            if !reading && !call.immersivePage { Button { sheet = .settings } label: {
                Group {
                    if call.active { Image(systemName: "slider.horizontal.3").font(.system(size: 17)).frame(width: 40, height: 40) }
                    else { Text("设置").font(VoiceStyle.font(12)).padding(.horizontal, 8).frame(height: 40) }
                }.foregroundStyle(VoiceStyle.faint)
            }.accessibilityLabel("设置").padding(.trailing, 12) }
            if !call.bound {
                VStack(spacing: 16) {
                    Text("Public").font(VoiceStyle.font(28, weight: .semibold))
                    Text("独立访客会话 · 无需登录飞书").font(VoiceStyle.font(14))
                    if call.publicPreparing { ProgressView("正在准备…") }
                    else {
                        Text(call.publicError.isEmpty ? "准备后即可和 V 通话。" : call.publicError).multilineTextAlignment(.center)
                        Button("重试准备 Public") { Task { await call.preparePublicIfNeeded(retry: true) } }.accessibilityIdentifier("retryPublic")
                    }
                }.padding(28).frame(maxWidth: .infinity, maxHeight: .infinity).background(VoiceStyle.background)
            }
            if !error.isEmpty {
                VStack(spacing: 12) {
                    Text(error).font(VoiceStyle.font(14)).multilineTextAlignment(.center)
                    Button("重新载入界面") { error = ""; host?.reload() }
                    if call.active { Button("结束通话", role: .destructive) { Task { await call.end() } } }
                }.padding(24).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18)).frame(maxWidth: 320).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }.background(VoiceStyle.background).tint(VoiceStyle.accent)
            .alert("和微光说话需要麦克风", isPresented: $call.sceneNeedsMicrophone) {
                Button("先看看", role: .cancel) {}
                Button("去设置") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
            } message: {
                Text("请在设置中允许 V Voice 使用麦克风，回来后再点「打个招呼」。")
            }
            .sheet(item: $sheet, onDismiss: { bindingLink = "" }) { _ in SettingsView(call: call, initialLink: bindingLink) }
            .task { if call.needsPublicPreparation { await call.preparePublicIfNeeded() } }
            .onOpenURL { url in
                if let link = VoiceBinding.link(fromDeepLink: url) {
                    bindingLink = link; error = ""; sheet = .settings; return
                }
                guard let destination = CallDestination.parse(url, callID: call.presentationID, documentIDs: Set(call.documents.map(\.id))) else { error = "这份内容已清除。"; return }
                sheet = nil
                if let host { navigate(destination, host: host) } else { pendingDestination = destination }
            }
    }
    private func navigate(_ destination: CallDestination, host: H5WebHost) {
        switch destination { case .call: host.showConversation(); case .document(let id): host.openDocument(id) }
    }
}

struct H5WebSurface: UIViewRepresentable {
    let call: CallCoordinator
    let snapshot: [String: Any]
    let foreground: Bool
    var onHost: (H5WebHost) -> Void
    var onError: (String) -> Void
    var onReading: (Bool) -> Void
    func makeCoordinator() -> H5WebHost { H5WebHost(call: call, onError: onError, onReading: onReading) }
    func makeUIView(context: Context) -> WKWebView {
        let host = context.coordinator
        host.latest = snapshot; host.foreground = foreground
        let web = host.makeWebView()
        Task { @MainActor in onHost(host) }
        return web
    }
    func updateUIView(_ web: WKWebView, context: Context) { context.coordinator.update(snapshot, foreground: foreground) }
    static func dismantleUIView(_ web: WKWebView, coordinator: H5WebHost) {
        coordinator.dispose(); web.configuration.userContentController.removeScriptMessageHandler(forName: "voice", contentWorld: .page)
        web.navigationDelegate = nil; web.uiDelegate = nil
    }
}

@MainActor final class H5WebHost: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKUIDelegate {
    weak var webView: WKWebView?
    let call: CallCoordinator
    let scheme: H5ResourceScheme
    var latest: [String: Any] = [:]
    var foreground = true
    private(set) var ready = false
    private var pending: Task<Void, Never>?
    private var documentID: String?
    private var returnToConversation = false
    private var delivery: H5DeliveryStore?
    private var fetching: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    /// Pages that failed this launch, and a page left unstarted while the App was in the background.
    private var pageFailures = 0, startInForeground = false
    private var lastCheck = Date.distantPast
    private var reading = false
    private var disposed = false
    private var camera: CameraPreview?
    private var cameraID: UUID?
    private var cameraOwner: String?
    private var cameraLayer: CameraLayerView?
    private func stopCamera() {
        camera?.stop(); camera = nil; cameraID = nil; cameraOwner = nil
        cameraLayer?.removeFromSuperview(); cameraLayer = nil
    }
    private var pageID = UUID().uuidString
    // An in-page action history must never follow a switch of accounts,
    // including two conversations served from the same origin.
    private var sceneBinding: Int?
    private let cacheRoot: URL?
    private let onError: (String) -> Void
    private let onReading: (Bool) -> Void
    init(call: CallCoordinator, cacheRoot: URL? = nil, deliveryStore: H5DeliveryStore? = nil, onError: @escaping (String) -> Void, onReading: @escaping (Bool) -> Void = { _ in }) { self.call = call; scheme = H5ResourceScheme(call: call); self.cacheRoot = cacheRoot; delivery = deliveryStore; self.onError = onError; self.onReading = onReading }
    func makeWebView() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent(); config.allowsInlineMediaPlayback = true
        // A silent video may start by itself, as on the web page. Nothing on the page is heard (FilmSound.swift).
        config.mediaTypesRequiringUserActionForPlayback = .audio
        config.setURLSchemeHandler(scheme, forURLScheme: "vvoice-h5")
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "voice")
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false; web.backgroundColor = UIColor(VoiceStyle.background)
        web.scrollView.contentInsetAdjustmentBehavior = .never; web.scrollView.isScrollEnabled = true; web.scrollView.bounces = false
        web.navigationDelegate = self; web.uiDelegate = self; web.isInspectable = false
        webView = web
        configureDelivery()
        call.fetchServedPage = { [weak self] in self?.checkForUpdates(force: true) }
        scheme.select(delivery?.preferred() ?? (try? H5Release.bundled()))
        reload(); return web
    }
    /// A link the page opens outside the App: any app or system link iOS can open (tel:, sms:, maps, other apps'
    /// links, the web). Not a list of allowed kinds (Tianyi 12-08: the App must not narrow what the page can open);
    /// only what is never a link to leave for: script, local and in-page addresses, the App's own pages, credentials.
    nonisolated static func outside(_ url: URL?) -> Bool {
        guard let url, let scheme = url.scheme?.lowercased(), url.user == nil, url.password == nil else { return false }
        return !["javascript", "file", "data", "blob", "about", "vvoice-h5"].contains(scheme)
    }
    static func trusted(_ url: URL?, mainFrame: Bool) -> Bool { mainFrame && url?.user == nil && url?.password == nil && url?.port == nil && url?.scheme == "vvoice-h5" && url?.host == "app" && ["/index.html","/","/compare","/comparison.html"].contains(url?.path ?? "") }
    func update(_ value: [String: Any], foreground: Bool) {
        latest = value; self.foreground = foreground
        if camera != nil && (!foreground || value["visible"] as? Bool != true || !call.active || cameraOwner != call.presentationID) { stopCamera() }
        if foreground, startInForeground, !ready { startInForeground = false; reload() }
        configureDelivery()
        if let sceneBinding, sceneBinding != call.api.bindingRevision {
            reload()
            return
        }
        if call.active { fetching?.cancel(); fetching = nil }
        if !foreground { pending?.cancel(); pending = nil; call.silenceFilm(); webView?.pauseAllMediaPlayback(completionHandler: nil); return }
        applyStagedIfSafe()
        checkForUpdates()
        guard ready, pending == nil else { return }
        pending = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(180))
            guard !Task.isCancelled, let self else { return }; self.pending = nil; self.push()
        }
    }
    private func push() {
        guard ready, foreground, let webView else { return }
        if call.scene != nil { sceneBinding = call.api.bindingRevision }
        webView.callAsyncJavaScript("window.VVoiceH5?.receive(snapshot)", arguments: ["snapshot":latest], in: nil, in: .page, completionHandler: nil)
        if returnToConversation { returnToConversation = false; webView.evaluateJavaScript("window.VVoiceH5?.showConversation()") }
        if let id = documentID { documentID = nil; webView.callAsyncJavaScript("window.VVoiceH5?.openDocument(id)", arguments: ["id":id], in: nil, in: .page, completionHandler: nil) }
        if call.active, webView.url?.path == "/compare" || call.active && webView.url?.path == "/comparison.html" { reload() }
    }
    func showConversation() { returnToConversation = true; push() }
    func openDocument(_ id: String) { documentID = id; push() }
    private func configureDelivery() {
        let base = call.api.record?.binding.baseURL
        guard base != delivery?.baseURL else { return }
        fetching?.cancel(); fetching = nil; lastCheck = .distantPast
        delivery = base.map { H5DeliveryStore(baseURL: $0, cacheRoot: cacheRoot) }
        // Losing/changing a binding cannot reuse a different origin's remote page.
        if scheme.release != nil { scheme.select(try? H5Release.bundled()); reload() }
    }
    func checkForUpdates(force: Bool = false) {
        guard !disposed, foreground, !call.active, let delivery,
              force || Date().timeIntervalSince(lastCheck) > 600 else { return }
        if fetching != nil {
            guard force else { return }
            // A deliberate new check must not be swallowed by an earlier download.
            // Cancelled tasks cannot stage a release or clear the replacement task.
            fetching?.cancel(); fetching = nil
        }
        lastCheck = Date()
        fetching = Task { [weak self] in
            do { try await delivery.fetch() } catch { /* Keep the current verified UI. */ }
            guard !Task.isCancelled, let self, self.delivery === delivery, !self.disposed else { return }
            self.fetching = nil; self.applyStagedIfSafe()
        }
    }
    func applyStagedIfSafe() {
        guard ready, foreground, latest["visible"] as? Bool == true, !reading, !call.immersivePage, !call.active,
              let release = delivery?.preferred(), release.revision != scheme.release?.revision,
              !["/compare", "/comparison.html"].contains(webView?.url?.path ?? "") else { return }
        scheme.select(release); reload()
    }
    func reload() {
        guard !disposed else { return }
        stopCamera(); ready = false; call.silenceFilm(); call.immersivePage=false; sceneBinding=nil
        if reading { reading = false; onReading(false) }
        if let release = scheme.release { delivery?.attempting(release) }
        pageID = UUID().uuidString
        webView?.configuration.userContentController.removeAllUserScripts()
        webView?.configuration.userContentController.addUserScript(WKUserScript(source: "window.__VVoicePageID = '\(pageID)';", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView?.load(URLRequest(url: URL(string: "vvoice-h5://app/index.html")!))
        armWatchdog()
    }
    private func armWatchdog() {
        watchdog?.cancel()
        watchdog = Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled, let self, !self.ready, !self.disposed else { return }
            // A page cannot start while the App is in the background; that is not the page's failure.
            guard self.foreground else { self.startInForeground = true; return }
            self.failedPage()
        }
    }
    private func failedPage() {
        watchdog?.cancel(); watchdog = nil
        pageFailures += 1
        if let release = scheme.release, release.revision != "bundled" {
            let dropped = delivery?.failed(release) ?? true
            CallDiagnostics.record("h5.page-failed", code: "rev=\(release.revision.prefix(12)) dropped=\(dropped) n=\(pageFailures) foreground=\(foreground)")
            // A page that started before is loaded again; one that keeps failing gives way to the App's own for this launch.
            if dropped { scheme.select(delivery?.preferred() ?? (try? H5Release.bundled())) }
            else if pageFailures > 2 { scheme.select(try? H5Release.bundled()) }
            reload()
        } else if !foreground { startInForeground = true }
        else { onError("界面暂时无法载入，请重新加载。") }
    }
    func dispose() { stopCamera(); call.immersivePage=false; disposed = true; pending?.cancel(); fetching?.cancel(); watchdog?.cancel(); pending = nil; fetching = nil; watchdog = nil; ready = false }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard Self.trusted(message.frameInfo.request.url, mainFrame: message.frameInfo.isMainFrame),
              let value = message.body as? [String: Any], value["pageID"] as? String == pageID, let action = value["action"] as? String,
              let bytes = try? JSONSerialization.data(withJSONObject: value), bytes.count <= (action == "uploadReference" ? 3_000_000 : action == "share" ? 220_000 : 32_000) else { replyHandler(nil, "不受支持的页面请求"); return }
        let payload = value["payload"] as? [String: Any] ?? [:], owner = value["callID"] as? String ?? ""
        guard action == "ready" || ready else { replyHandler(nil, "界面正在更新，请稍后重试。"); return }
        let receivedPageID = pageID
        Task { @MainActor in
            do {
                guard !self.disposed, self.pageID == receivedPageID else { throw CancellationError() }
                let response = try await self.command(action, payload: payload, owner: owner)
                replyHandler(response, nil)
            } catch { replyHandler(nil, error is CancellationError ? "通话已更新，请重试。" : error.localizedDescription) }
        }
    }
    func command(_ action: String, payload: [String: Any], owner: String) async throws -> [String: Any] {
        let owned = owner == call.presentationID
        switch action {
        case "ready":
            guard payload["bridgeVersion"] as? Int == H5Release.bridgeVersion else { failedPage(); throw VoiceError.protocolMismatch }
            ready = true; watchdog?.cancel(); watchdog = nil; pageFailures = 0; startInForeground = false
            if let release = scheme.release {
                delivery?.confirm(release); CallDiagnostics.record("h5.page-ready", code: "rev=\(release.revision.prefix(12)) build=\(release.build ?? "-")")
                let page = CallCoordinator.PageVersion(build: release.build, updated: release.updated, bundled: release.revision == "bundled")
                if call.page != page { call.page = page; call.pageFreshness = .unknown }
            }
            await call.refreshOptions(); latest = H5Snapshot.make(call, visible: foreground); push()
            checkForUpdates()
        case "sceneVisibility":
            guard owned, let open=payload["open"] as? Bool, !open || call.scene != nil else { throw CancellationError() }
            call.immersivePage=open
            return [:]
        case "scenePlayback":
            guard foreground, latest["visible"] as? Bool == true else { throw CancellationError() }
            return try call.scenePlayback(owner:owner)
        case "dial":
            let inScene = payload["scene"] as? Int == 1
            let requestingPage = pageID, visit = call.sceneVisit
            if inScene {
                guard owned, foreground, latest["visible"] as? Bool == true,
                      call.scene != nil, call.immersivePage, !call.active else { throw CancellationError() }
            }
            await webView?.pauseAllMediaPlayback()
            let requestingPermission = call.permission == .undetermined
            if requestingPermission { await call.requestMicrophone() }
            if inScene {
                // The system may answer before the presenting scene is active.
                // Only the tap that displayed this sheet can finish this dial.
                if requestingPermission {
                    for _ in 0..<50 {
                        guard !disposed, requestingPage == pageID, visit == call.sceneVisit,
                              call.immersivePage, owner == call.presentationID, !call.active else { return [:] }
                        if foreground && call.appScenePhase == .active && latest["visible"] as? Bool == true { break }
                        try await Task.sleep(for: .milliseconds(25))
                    }
                }
                guard !disposed, requestingPage == pageID, visit == call.sceneVisit,
                      call.immersivePage, owner == call.presentationID, !call.active,
                      foreground, call.appScenePhase == .active, latest["visible"] as? Bool == true else { return [:] }
                if call.permission == .denied {
                    call.sceneNeedsMicrophone = true
                    return [:]
                }
            }
            do { try await call.startOrContinue(inScene:inScene) } catch { call.report(error); throw error }
        case "end", "redial", "resume", "mute", "steer", "cancel", "shown":
            guard owned else { throw CancellationError() }
            switch action {
            case "end": await call.end()
            case "redial": await call.end(); try await call.startOrContinue()
            case "resume": await call.resume()
            case "mute": call.toggleMute()
            case "steer": return ["message":try await call.sendSupplement(payload["text"] as? String ?? "")]
            case "cancel": try await call.cancelTasks()
            case "shown": if let id = payload["id"] as? String { await call.resultWasShown(id) }
            default: break
            }
        case "document":
            guard owned, call.active, let id = payload["id"] as? String, let document = call.documents.first(where: { $0.id == id }) else { throw VoiceError.connection }
            return ["id":id,"text":document.text]
        case "model":
            guard !call.active, let id = payload["id"] as? String, let model = VoiceModel(rawValue: id), call.modelOptions.contains(where: { $0.id == id && $0.available && $0.nativeModel != nil }) else { throw VoiceError.unavailable }; call.model = model
        case "voice":
            guard !call.active, let id = payload["id"] as? String, call.grokVoices.contains(where: { $0.id == id }) else { throw VoiceError.unavailable }; call.grokVoice = id
        case "avatarDisplayed":
            guard owned, foreground, latest["visible"] as? Bool == true, call.active,
                  let id = payload["pictureID"] as? String, VoiceAvatar.pictures[id] != nil else { throw CancellationError() }
            call.islandDidDisplayReaction(id, owner: owner)
            return [:]
        // How far the voice has got (the page follows it on the call board, as the web page does).
        case "audioProgress": return try call.audioProgress(owner: owner)
        case "film": return try await call.film(payload, owner: owner)
        case "reading":
            guard owned, let reading = payload["reading"] as? Bool else { throw CancellationError() }
            self.reading = reading
            onReading(reading)
            return [:]
        case "avatar", "avatarEvents": return try await call.h5Cosmetic(action == "avatar" ? "avatar" : "avatar-events", body: payload, owner: owner)
        // Page features (the call board and whatever comes after it): the page asks the service for
        // `/api/page/<name>` with a JSON body. The service decides what exists and who may use it; the App
        // only relays, for the page that owns the call. New features need no App update.
        case "service":
            guard let route = payload["route"] as? String, let body = payload["body"] as? [String: Any] else { throw VoiceError.protocolMismatch }
            return try await call.pageRequest(route, body: body, owner: owner)
        case "cameraStart", "cameraFrame", "cameraStop", "cameraLayout":
            guard owned, foreground, call.active, latest["visible"] as? Bool == true,
                  let id = (payload["cameraID"] as? String).flatMap(UUID.init(uuidString:)) else { throw CancellationError() }
            if action == "cameraStart" {
                stopCamera()
                let preview = CameraPreview()
                camera = preview; cameraID = id; cameraOwner = owner
                do {
                    guard await AVCaptureDevice.requestAccess(for: .video) else { throw CameraUnavailable() }
                    guard camera === preview, call.active, call.presentationID == owner, foreground else { throw CancellationError() }
                    let canFlip = try await preview.start(position: payload["facing"] as? String == "user" ? .front : .back)
                    guard camera === preview else { throw CancellationError() }
                    return ["canFlip":canFlip]
                } catch { if camera === preview { stopCamera() }; throw error }
            }
            guard cameraID == id, cameraOwner == owner, let preview = camera else { throw CancellationError() }
            if action == "cameraStop" { stopCamera(); return [:] }
            if action == "cameraLayout" {
                guard let web = webView else { throw CancellationError() }
                func box(_ v: Any?) -> CGRect? {
                    guard let n = v as? [Double], n.count >= 4, n.allSatisfy({ $0.isFinite && abs($0) < 20_000 }), n[2] >= 0, n[3] >= 0 else { return nil }
                    return CGRect(x: n[0], y: n[1], width: n[2], height: n[3])
                }
                guard let rect = box(payload["rect"]) else { throw VoiceError.protocolMismatch }
                let holes = ((payload["holes"] as? [[Double]]) ?? []).prefix(8).compactMap { v in box(v).map { ($0, CGFloat(min(max(v.count > 4 ? v[4] : 0, 0), 200))) } }
                if cameraLayer == nil, let (session, device) = preview.previewSession() {
                    let view = CameraLayerView(session: session, device: device); web.addSubview(view); cameraLayer = view
                }
                cameraLayer?.apply(frame: rect, radius: CGFloat(min(max(payload["radius"] as? Double ?? 0, 0), 200)), holes: holes, visible: payload["visible"] as? Bool == true)
                return ["layer": cameraLayer != nil]
            }
            let jpeg = try await preview.jpeg()
            guard camera === preview, call.active, call.presentationID == owner, foreground else { throw CancellationError() }
            return jpeg.map { ["jpeg":$0.base64EncodedString()] } ?? [:]
        case "uploadReference":
            guard owned, foreground, let jpeg = payload["jpeg"] as? String, jpeg.utf8.count <= 1_398_104,
                  let bytes = Data(base64Encoded: jpeg), bytes.count <= 1024 * 1024,
                  bytes.starts(with: [0xff, 0xd8, 0xff]) else { throw VoiceError.protocolMismatch }
            let still = payload["still"] as? Bool == true
            // A live camera frame waits while the call's own audio is queued: the audio goes first.
            if !still, call.uplinkBusy { return ["id": "camera-frame", "direct": false] }
            return try await call.uploadReference(bytes, owner: owner, still: still, attachment: payload["attachment"] as? Bool == true)
        case "saveMedia":
            guard owned, let text = payload["url"] as? String, let url = URL(string: text), let kind = payload["kind"] as? String else { throw VoiceError.protocolMismatch }
            try await MediaLibrarySaver.save(url: url, kind: kind)
            return [:]
        case "share":
            guard owned, let text = payload["text"] as? String, text.utf8.count <= 200_000 else { throw VoiceError.protocolMismatch }
            let controller = UIActivityViewController(activityItems: [text], applicationActivities: nil)
            if let webView, let vc = webView.window?.rootViewController { controller.popoverPresentationController?.sourceView = webView; controller.popoverPresentationController?.sourceRect = CGRect(x: webView.bounds.midX, y: 60, width: 1, height: 1); vc.present(controller, animated: true) }
        default: throw VoiceError.protocolMismatch
        }
        return ["snapshot":H5Snapshot.make(call, visible: foreground)]
    }
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        let comparison = ["/compare", "/comparison.html"].contains(webView.url?.path ?? "")
        // The call H5 owns env(safe-area-inset-*); the separate comparison page
        // expects a browser viewport below the system bar and scrolls its body.
        let safe = webView.window?.safeAreaInsets ?? .zero
        webView.scrollView.contentInset = comparison ? UIEdgeInsets(top: safe.top, left: 0, bottom: safe.bottom, right: 0) : .zero
        webView.scrollView.setContentOffset(CGPoint(x: 0, y: -webView.scrollView.contentInset.top), animated: false)
    }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { ready = false; armWatchdog() }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { if ["/compare", "/comparison.html"].contains(webView.url?.path ?? "") { ready = true; watchdog?.cancel(); if call.active { reload() } } }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { if scheme.release?.revision == "bundled" { reload() } else { failedPage() } }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { if (error as NSError).code != NSURLErrorCancelled { failedPage() } }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { if (error as NSError).code != NSURLErrorCancelled { failedPage() } }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        if Self.trusted(url, mainFrame: true) { decisionHandler(.allow); return }
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated, Self.outside(url), let url { UIApplication.shared.open(url) }
    }
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
}
