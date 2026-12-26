import Foundation
#if IN_TESTS
  @testable import BridgePhone
#endif

/// All that the share sheet can ask of the Mac: which sessions there are, take a file, take a message. There is no
/// way to answer a request or to let an agent go further, and no function that takes any other address.
final class ShareClient: NSObject, URLSessionTaskDelegate, Sendable {
  struct Session: Decodable, Equatable, Sendable, Identifiable {
    let id: String
    let title: String
    let folder: String
    let updated: String
    /// It has asked for something, or is at work: what is sent now is told to it after that.
    let waits: Bool
    let works: Bool

    private enum Keys: String, CodingKey { case thread, project, pendingPermissions }
    private struct Thread: Decodable { let id: String; let title: String?; let updated_at: String?; let running: Bool? }
    private struct Project: Decodable { let name: String? }
    private struct Asked: Decodable {}
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: Keys.self)
      let thread = try c.decode(Thread.self, forKey: .thread)
      id = thread.id
      title = thread.title ?? ""
      updated = thread.updated_at ?? ""
      works = thread.running ?? false
      folder = try c.decodeIfPresent(Project.self, forKey: .project)?.name ?? ""
      waits = try !(c.decodeIfPresent([Asked].self, forKey: .pendingPermissions) ?? []).isEmpty
    }
  }
  struct Failure: Error, Equatable { let text: String }

  private let base: URL
  private let key: DeviceKey
  private let session: URLSession

  init(_ address: BridgeAddress, _ key: DeviceKey) {
    base = address.url
    self.key = key
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.httpCookieStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 20
    session = URLSession(configuration: config)
    super.init()
  }

  func sessions() async throws -> [Session] {
    struct Board: Decodable { let items: [Session] }
    let a: Board = try await answer(request("/api/board"))
    return a.items.sorted { $0.updated > $1.updated }
  }

  /// The file goes from the disk: a share sheet is ended when it takes much memory.
  func upload(_ file: URL, name: String) async throws -> String {
    struct Up: Decodable { let path: String }
    let body = try Self.body(of: file, name: name)
    defer { try? FileManager.default.removeItem(at: body) }
    var r = request("/api/uploads", method: "POST")
    r.timeoutInterval = 120
    let a: Up = try await answer(r, from: body)
    return a.path
  }

  func send(_ text: String, attachments: [String], id: String, to: Session) async throws {
    struct Message: Encodable { let prompt: String; let clientMessageId: String; let attachments: [String]; let steer: Bool; let interrupt: Bool }
    struct Sent: Decodable {}
    // Always behind what goes on, whatever the setting for the conversation is: put into it, it would close a request
    // that came up a moment ago and that nobody here has seen.
    var r = request("/api/threads/\(to.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? "")/messages", method: "POST")
    r.httpBody = try JSONEncoder().encode(Message(prompt: text, clientMessageId: id, attachments: attachments, steer: false, interrupt: false))
    let _: Sent = try await answer(r)
  }

  private func request(_ path: String, method: String = "GET") -> URLRequest {
    var r = URLRequest(url: base.appending(path: path))
    r.httpMethod = method
    r.setValue(key.header, forHTTPHeaderField: "Cookie")
    if method == "POST" { r.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    return r
  }

  private struct Said: Decodable { let error: String? }
  private func answer<T: Decodable>(_ r: URLRequest, from file: URL? = nil) async throws -> T {
    let data: Data, response: URLResponse
    do { (data, response) = if let file { try await session.upload(for: r, fromFile: file, delegate: self) } else { try await session.data(for: r, delegate: self) } } catch { throw Failure(text: "맥에 연결하지 못했습니다.") }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else {
      let said = try? JSONDecoder().decode(Said.self, from: data)
      if status == 401 { throw Failure(text: "이 iPhone의 등록이 끊겼습니다. 브릿지 앱을 열어 다시 등록해 주세요.") }
      throw Failure(text: said?.error ?? "맥이 요청을 처리하지 못했습니다(\(status)).")
    }
    do { return try JSONDecoder().decode(T.self, from: data) } catch { throw Failure(text: "맥의 Bridge와 앱의 버전이 맞지 않습니다.") }
  }

  /// The key goes to this one address only.
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }

  /// `{"name": …, "dataBase64": …}`, written piece by piece.
  static func body(of file: URL, name: String) throws -> URL {
    let out = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).json")
    guard FileManager.default.createFile(atPath: out.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete]) else { throw Failure(text: "보낼 준비를 하지 못했습니다.") }
    var whole = false
    defer { if !whole { try? FileManager.default.removeItem(at: out) } }
    let from = try FileHandle(forReadingFrom: file)
    defer { try? from.close() }
    let to = try FileHandle(forWritingTo: out)
    defer { try? to.close() }
    let named = String(decoding: try JSONEncoder().encode(["name": name]), as: UTF8.self).dropLast()
    try to.write(contentsOf: Data("\(named),\"dataBase64\":\"".utf8))
    // A multiple of three, so that the pieces join without padding in between.
    while let piece = try from.read(upToCount: 3 * 256 * 1024), !piece.isEmpty { try to.write(contentsOf: piece.base64EncodedData()) }
    try to.write(contentsOf: Data("\"}".utf8))
    whole = true
    return out
  }
}
