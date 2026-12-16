import AppIntents
import Foundation

private func bridgeServerBaseURL() -> String {
    if let port = ProcessInfo.processInfo.environment["PORT"], !port.isEmpty {
        return "http://127.0.0.1:\(port)"
    }
    return "http://127.0.0.1:4173"
}

@available(macOS 27.3, *)
public struct AbortBridgeThreadIntent: LiveActivityIntent {
    public static var title: LocalizedStringResource = "Bridge 작업 중단"
    public static var description = IntentDescription("실행 중인 Bridge 세션을 중단합니다.")

    @Parameter(title: "Thread ID")
    public var threadId: String

    public init() {
        self.threadId = ""
    }

    public init(threadId: String) {
        self.threadId = threadId
    }

    public func perform() async throws -> some IntentResult {
        guard !threadId.isEmpty,
              let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: "\(bridgeServerBaseURL())/api/threads/\(encoded)/abort") else {
            return .result()
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 4
        _ = try? await URLSession.shared.data(for: req)
        return .result()
    }
}

@available(macOS 27.3, *)
public struct ResolveBridgePermissionIntent: LiveActivityIntent {
    public static var title: LocalizedStringResource = "Bridge 권한 응답"
    public static var description = IntentDescription("대기 중인 Bridge 권한 요청에 응답합니다.")

    @Parameter(title: "Thread ID")
    public var threadId: String

    @Parameter(title: "Request ID")
    public var requestId: String

    @Parameter(title: "Option ID")
    public var optionId: String

    public init() {
        self.threadId = ""
        self.requestId = ""
        self.optionId = ""
    }

    public init(threadId: String, requestId: String, optionId: String) {
        self.threadId = threadId
        self.requestId = requestId
        self.optionId = optionId
    }

    public func perform() async throws -> some IntentResult {
        guard !threadId.isEmpty, !requestId.isEmpty,
              let tEnc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let rEnc = requestId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: "\(bridgeServerBaseURL())/api/threads/\(tEnc)/permissions/\(rEnc)") else {
            return .result()
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 4
        let payload: [String: Any] = ["optionId": optionId.isEmpty ? NSNull() : optionId]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        _ = try? await URLSession.shared.data(for: req)
        return .result()
    }
}
