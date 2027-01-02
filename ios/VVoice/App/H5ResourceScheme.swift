import Foundation
import WebKit

@MainActor final class H5ResourceScheme: NSObject, WKURLSchemeHandler {
    private let call: CallCoordinator
    private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]
    // A whole page pins one validated release, including subresources and comparison.
    private(set) var release: H5Release?
    init(call: CallCoordinator) { self.call = call }
    func select(_ release: H5Release?) { self.release = release }
    static func resourcePath(_ url: URL) -> String? {
        guard url.scheme == "vvoice-h5", url.host == "app", url.user == nil, url.password == nil, url.port == nil else { return nil }
        let path = url.path == "/" ? "index.html" : url.path == "/compare" ? "comparison.html" : String(url.path.dropFirst())
        guard !path.isEmpty, !path.contains(".."), !path.contains("\\"), !path.hasPrefix("/") else { return nil }
        return path
    }
    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, let path = Self.resourcePath(url) else { urlSchemeTask.didFailWithError(CocoaError(.fileReadNoPermission)); return }
        let id = ObjectIdentifier(urlSchemeTask)
        let release = self.release
        tasks[id] = Task { [weak self] in
            guard let self else { return }
            do {
                let data: Data, mime: String
                var offset: Int?
                if path.hasPrefix("api/glimmer/") {
                    guard let current = self.call.scene, let asset = current.item(url),
                          H5WebHost.trusted(webView.url, mainFrame:true), webView.url?.path == "/index.html",
                          urlSchemeTask.request.httpMethod == "GET" else {
                        throw CocoaError(.fileReadNoPermission)
                    }
                    data = try await self.call.api.sceneFile(asset)
                    guard self.call.scene == current else { throw CancellationError() }
                    mime = asset.mime
                    if let i=asset.piece { offset=i*VoiceSceneCatalog.stride }
                } else if path == "api/comparison" {
                    data = try JSONSerialization.data(withJSONObject: await self.call.api.call("comparison")); mime = "application/json"
                } else if path.hasPrefix("api/comparison/audio/") {
                    guard !self.call.active else { throw CocoaError(.fileReadNoPermission) }
                    let clip = String(path.dropFirst("api/comparison/audio/".count))
                    data = try await self.call.api.comparisonAudio(clip); mime = "audio/wav"
                } else {
                    guard let bytes = release?.files[path] else { throw CocoaError(.fileReadNoPermission) }
                    data = bytes
                    mime = ["html":"text/html","js":"text/javascript","mjs":"text/javascript","css":"text/css","webp":"image/webp","png":"image/png","svg":"image/svg+xml"][URL(fileURLWithPath: path).pathExtension] ?? "application/octet-stream"
                }
                guard !Task.isCancelled, self.tasks[id] != nil else { return }
                var headers = ["Content-Type":mime + (mime.hasPrefix("text/") ? "; charset=utf-8" : ""),"Content-Length":String(data.count),"Access-Control-Allow-Origin":"*","Cache-Control":"no-store"]
                if let offset {
                    headers["X-Room-Offset"] = String(offset)
                    headers["Access-Control-Expose-Headers"] = "X-Room-Offset"
                }
                let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields:headers)!
                urlSchemeTask.didReceive(response); urlSchemeTask.didReceive(data); urlSchemeTask.didFinish(); self.tasks[id] = nil
            } catch {
                guard !Task.isCancelled, self.tasks[id] != nil else { return }; urlSchemeTask.didFailWithError(error); self.tasks[id] = nil
            }
        }
    }
    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) { tasks.removeValue(forKey: ObjectIdentifier(urlSchemeTask))?.cancel() }
}

/// Optional same-service assets. The base URL and caller identity remain native.
/// Only the trusted page and the current binding can use this catalogue.
struct VoiceSceneCatalog: Decodable, Equatable {
    struct File: Decodable, Equatable {
        let length: Int
        let sha256: String
        var pieces: [String]?
    }
    struct Item {
        let name: String
        let mime: String
        let bytes: Int
        let digest: String
        let piece: Int?
    }
    let version: Int
    let model: String
    let journal: Bool
    let assets: [String: File]
    static let stride = 1_048_576
    private static let allowed: Set<String> = [
        "room.mjs", "room.css", "portal.mjs", "speech.mjs", "still.webp", "near.webp",
        "wide.webp", "horizon.webp", "dawn.webp", "iris.webp", "face.br", "body.br", "voice.br", "outfit.br"
    ]
    static func read(_ raw: Any?, models: [VoiceModelOption]) -> Self? {
        guard let raw = raw as? [String: Any],
              JSONSerialization.isValidJSONObject(raw),
              let data = try? JSONSerialization.data(withJSONObject: raw), data.count < 20_000,
              let m = try? JSONDecoder().decode(Self.self, from: data),
              m.version == 1, m.model == "ultra", Set(m.assets.keys) == allowed,
              models.contains(where: { $0.id == m.model && $0.available && $0.nativeModel != nil && $0.nativeTransport == "gateway-relay" }) else { return nil }
        var total = 0
        for (name,file) in m.assets {
            guard (1...24*stride).contains(file.length),
                  (file.pieces?.count ?? 0) == (name.hasSuffix(".br") ? (file.length+stride-1)/stride : 0),
                  ([file.sha256]+(file.pieces ?? [])).allSatisfy({ $0.utf8.count == 64 && $0.allSatisfy { $0.isHexDigit } }) else { return nil }
            total += file.length
        }
        return total <= 64*stride ? m : nil
    }
    func item(_ url: URL) -> Item? {
        guard let c = URLComponents(url:url, resolvingAgainstBaseURL:false), c.scheme == "vvoice-h5", c.host == "app",
              c.port == nil, c.user == nil, c.password == nil, c.fragment == nil else { return nil }
        let name = url.lastPathComponent
        guard c.percentEncodedPath == "/api/glimmer/" + name, Self.allowed.contains(name), let file = assets[name] else { return nil }
        var part: Int?, seen = Set<String>()
        for arg in c.queryItems ?? [] {
            guard seen.insert(arg.name).inserted, ["piece","retry","try"].contains(arg.name),
                  let s=arg.value, let n=Int(s), (0...9999).contains(n), String(n)==s else { return nil }
            if arg.name == "piece" { part=n }
        }
        let kind = ["mjs":"text/javascript","css":"text/css","webp":"image/webp","br":"application/octet-stream"][url.pathExtension]!
        guard let part else { return Item(name:name,mime:kind,bytes:file.length,digest:file.sha256,piece:nil) }
        guard let pieces=file.pieces, pieces.indices.contains(part) else { return nil }
        return Item(name:name,mime:kind,bytes:min(Self.stride,file.length-part*Self.stride),digest:pieces[part],piece:part)
    }
}
