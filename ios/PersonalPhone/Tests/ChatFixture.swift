#if targetEnvironment(simulator)
import SwiftUI

/// Separately installed on the disposable simulator only. An app in front issues a
/// one-use local chat request. No Feishu account, user messages, or provider calls.
@main
struct ChatFixture: App {
    @Environment(\.scenePhase) private var phase
    @State private var progress = "正在等待"
    @State private var answer = ""
    private let gate = ProcessInfo.processInfo.environment["LOCAL_GATE"]
    @State private var screen = 0
    @State private var started = false
    @State private var left = false
    var body: some Scene {
        WindowGroup {
            NavigationStack {
                VStack(spacing: 20) {
                    Label("隔离测试 · 仅本机", systemImage: "lock.shield")
                        .font(.subheadline).foregroundStyle(.secondary)
                    Spacer()
                    HStack {
                        Spacer()
                        VStack(alignment: .leading, spacing: 8) {
                            Text("ask_poki").font(.subheadline.weight(.medium))
                            Text(gate == nil ? "请算一下 47 × 13。" : "帮我查一下去成都的登机口。").font(.body)
                        }.padding().foregroundStyle(.white)
                            .background(.blue, in: RoundedRectangle(cornerRadius: 20))
                    }
                    if let gate {
                        VStack(spacing: 14) {
                            switch screen {
                            case 0:
                                Button("查看行程") { screen = 1 }
                            case 1:
                                Text("我的行程")
                                Button("上海至成都") { screen = 2 }
                            default:
                                Text("上海至成都 · 登机口").foregroundStyle(.secondary)
                                Text(gate).font(.title.monospacedDigit()).bold()
                            }
                        }.buttonStyle(.bordered).padding(20)
                    }
                    if !answer.isEmpty {
                        HStack {
                            Text(answer).font(.title2.weight(.medium)).padding()
                                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20))
                            Spacer()
                        }
                    }
                    Spacer()
                    Text(progress).font(.footnote).foregroundStyle(.secondary)
                }.padding(24).navigationTitle("模拟聊天")
            }
            .onChange(of: phase, initial: true) { _, next in
                if started && next != .active { left = true }
                if !started && next == .active {
                    started = true
                    Task { @MainActor in await send() }
                }
            }
        }
    }
    @MainActor private func send() async {
        let env = ProcessInfo.processInfo.environment
        guard let token = env["LOCAL_CHALLENGE"], UUID(uuidString: token) != nil,
              let seconds = Int(env["LOCAL_DELAY"] ?? ""), (1...900).contains(seconds),
              let port = UInt16(env["LOCAL_PORT"] ?? ""), port > 1024,
              let url = URL(string: "http://127.0.0.1:\(port)/\(token)") else { return }
        progress = "保持聊天在前台，\(seconds) 秒后自动发起测试"
        do {
            // A single long sleep can use tens of seconds of default timer tolerance.
            // Only the foreground client has a timer. Voice receives no advance traffic.
            try await Task.sleep(for: .seconds(seconds), tolerance: .zero)
            guard !left, phase == .active else { progress = "前台状态已改变，取消测试"; return }
            var request = URLRequest(url: url, timeoutInterval: 35)
            request.httpMethod = "POST"
            let task = gate == nil ? "fixture: 47 * 13" : "fixture: read itinerary"
            request.httpBody = Data(task.utf8)
            progress = "正在等待手机回执"
            let (data, response) = try await URLSession.shared.data(for: request)
            guard !left, phase == .active, (response as? HTTPURLResponse)?.statusCode == 200,
                  String(decoding: data, as: UTF8.self) == (gate ?? "611"),
                  gate == nil || screen == 2 else { progress = "未通过"; return }
            answer = String(decoding: data, as: UTF8.self)
            progress = "已收到 V Voice 后台回执"
            try Data(token.utf8).write(to: URL.temporaryDirectory.appendingPathComponent("received"), options: .atomic)
        } catch { progress = "连接中断" }
    }
}
#endif
