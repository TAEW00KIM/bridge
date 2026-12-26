import Foundation

/// Every request to one Mac. The system's cookie store is off: the key is put on by hand from the Keychain, goes to this
/// address only, and a redirect is not followed.
final class BridgeClient: NSObject, SessionSource {
  let address: BridgeAddress
  private let session: URLSession
  private let key: Locked<DeviceKey?>
  /// Stands for one request to be registered. Changes with every answer to it.
  private let ticket = Locked<DeviceKey?>(nil)
  /// The user has ended it: an answer that still comes must not bring the key back.
  private let ended = Locked(false)

  init(_ address: BridgeAddress) {
    self.address = address
    key = Locked(KeyStore.load(host: address.url.absoluteString))
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.httpCookieStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 20
    config.waitsForConnectivity = false
    config.httpMaximumConnectionsPerHost = 6
    session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    super.init()
  }

  var hasKey: Bool { key.value != nil }

  // MARK: Requests

  private func request(_ path: String, _ query: [String: String] = [:], method: String = "GET", body: Data? = nil) -> URLRequest {
    var c = URLComponents(url: address.url, resolvingAgainstBaseURL: false)!
    c.percentEncodedPath = path
    if !query.isEmpty {
      c.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
      // "+" is a space to the server.
      c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    }
    var r = URLRequest(url: c.url!)
    r.httpMethod = method
    if let body {
      r.httpBody = body
      r.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let cookies = [key.value?.header, ticket.value?.header].compactMap { $0 }
    if !cookies.isEmpty { r.setValue(cookies.joined(separator: "; "), forHTTPHeaderField: "Cookie") }
    return r
  }

  /// The server renews the secret with ordinary answers, so every answer is looked at.
  private func keepCookies(_ response: HTTPURLResponse) {
    var fields: [String: String] = [:]
    for (k, v) in response.allHeaderFields { if let k = k as? String, let v = v as? String { fields[k] = v } }
    for cookie in HTTPCookie.cookies(withResponseHeaderFields: fields, for: address.url) {
      let made = DeviceKey(name: cookie.name, secret: cookie.value)
      if cookie.name.contains("bridge_device_"), !cookie.value.isEmpty {
        ended.with { over in
          guard !over else { return }
          key.value = made
          KeyStore.save(made, host: address.url.absoluteString)
        }
      } else if cookie.name.contains("bridge_request_") {
        ticket.value = cookie.value.isEmpty ? nil : made
      }
    }
  }

  private func data(_ r: URLRequest) async throws -> Data {
    let data: Data, response: URLResponse
    do {
      (data, response) = try await session.data(for: r)
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw BridgeError.unreachable
    }
    guard let http = response as? HTTPURLResponse else { throw BridgeError.unreachable }
    keepCookies(http)
    try Self.check(http, data)
    return data
  }

  static let notAdmitted = "맥은 답했지만 이 iPhone을 확인하지 못했습니다. 맥의 Bridge에서 원격 접속이 켜져 있는지, 두 기기의 Tailscale 계정이 같은지 봐 주세요."

  private static func check(_ http: HTTPURLResponse, _ data: Data) throws {
    if (200..<300).contains(http.statusCode) { return }
    struct Failure: Decodable { let error: String?; let code: String? }
    let failure = try? JSONDecoder().decode(Failure.self, from: data)
    if http.statusCode == 401, failure?.code == "device_unregistered" { throw BridgeError.unregistered }
    // Without JSON a 403 comes from the check of the device, before any of the rest.
    let text = failure?.error ?? (http.statusCode == 403 ? notAdmitted : "맥이 요청을 처리하지 못했습니다(\(http.statusCode)).")
    if http.statusCode == 409, failure?.code == "worktree_dirty" { throw BridgeError.dirty(text) }
    throw http.statusCode == 403 ? BridgeError.refused(text) : BridgeError.server(http.statusCode, text)
  }

  private func get<T: Decodable & Sendable>(_ path: String, _ query: [String: String] = [:]) async throws -> T {
    try await Self.decode(data(request(path, query)))
  }

  private func post<T: Decodable & Sendable>(_ path: String, _ body: some Encodable) async throws -> T {
    try await Self.decode(data(request(path, method: "POST", body: try JSONEncoder().encode(body))))
  }

  @concurrent private static func decode<T: Decodable & Sendable>(_ data: Data) async throws -> T {
    do { return try JSONDecoder().decode(T.self, from: data) } catch { throw BridgeError.server(200, "맥의 Bridge와 앱의 버전이 맞지 않습니다.") }
  }

  private static func escaped(_ id: String) -> String { id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? "" }
  private static func thread(_ id: String) -> String { "/api/threads/\(escaped(id))" }

  // MARK: Reading

  func board() async throws -> Board { try await get("/api/board") }
  /// All folders, also those without a session.
  func projects() async throws -> [Project] {
    struct Answer: Decodable { let projects: [Project] }
    let a: Answer = try await get("/api/projects")
    return a.projects
  }
  static let pageSize = 30
  func session(_ id: String) async throws -> SessionDetail { try await get(Self.thread(id), ["turnLimit": "\(Self.pageSize)", "lean": "1"]) }
  func older(_ id: String, before turn: String) async throws -> TurnPage {
    try await get(Self.thread(id), ["turnLimit": "\(Self.pageSize)", "lean": "1", "before": turn])
  }
  func rest(of turn: String, in id: String) async throws -> TurnRest { try await get("\(Self.thread(id))/turns/\(Self.escaped(turn))") }

  /// A picture by its path on the Mac. `width` in pixels: the Mac makes a smaller copy.
  func picture(_ path: String, width: Int?) async throws -> Data {
    var query: [String: String] = [:]
    if let width { query["w"] = "\(width)" }
    if path.hasPrefix(Attachment.sent) { return try await data(request(path, query)) }
    query["path"] = path
    return try await data(request("/api/files/raw", query))
  }

  /// `path` as an answer names it: whole, or from the folder of its session.
  func file(_ path: String, of session: SessionInfo) async throws -> MacFile {
    if path.hasPrefix("/") || path.hasPrefix("~/") { return try await get("/api/files/read", ["path": path]) }
    return try await get("/api/projects/\(Self.escaped(session.projectID))/file", ["path": path, "threadId": session.id])
  }

  func files(of session: SessionInfo, named words: String) async throws -> [String] {
    struct Answer: Decodable { let files: [String] }
    let a: Answer = try await get("/api/projects/\(Self.escaped(session.projectID))/files", ["threadId": session.id, "q": words])
    return a.files
  }
  func changes(of session: SessionInfo) async throws -> GitState {
    let answer = try await data(request("/api/projects/\(Self.escaped(session.projectID))/git", ["threadId": session.id]))
    // The Mac cuts a long one at any place, also in the middle of an emoji: half of one makes the whole answer unreadable.
    let whole = String(decoding: answer, as: UTF8.self).replacing(/\\u[dD][89abAB][0-9a-fA-F]{2}(?=\\n\\n\.\.\. \(truncated\))/, with: "")
    return try await Self.decode(Data(whole.utf8))
  }
  func usage(of provider: String, fresh: Bool) async throws -> UsageLimits? {
    let all: [String: UsageLimits] = try await get("/api/usage/limits", fresh ? ["provider": provider, "refresh": "1"] : ["provider": provider])
    return all[provider]
  }

  // MARK: Writing

  private struct Message: Encodable {
    let prompt: String
    let clientMessageId: String
    let attachments: [String]
    let steer: Bool
    let interrupt: Bool
  }

  /// The same `id` for the same message, also when it is sent again: the server takes it once.
  func send(_ text: String, attachments: [String], id: String, to thread: String, mode: BusyMode) async throws -> SendResult {
    try await post("\(Self.thread(thread))/messages", Message(prompt: text, clientMessageId: id, attachments: attachments, steer: mode == .steer, interrupt: mode == .interrupt))
  }

  func upload(name: String, _ bytes: Data) async throws -> UploadedFile {
    try await post("/api/uploads", ["name": name, "dataBase64": bytes.base64EncodedString()])
  }

  private struct Done: Decodable, Sendable {}

  /// Makes room in a long conversation: what was said is put into fewer words for the agent.
  /// The Mac answers when it is done, which can take minutes.
  func compact(_ thread: String) async throws {
    var r = request("\(Self.thread(thread))/compact", method: "POST", body: Data("{}".utf8))
    r.timeoutInterval = 660
    _ = try await data(r)
  }

  func goOn(_ thread: String) async throws { let _: Done = try await post("\(Self.thread(thread))/resume", [String: String]()) }
  func leaveCut(_ thread: String) async throws { let _: Done = try await Self.decode(data(request("\(Self.thread(thread))/resume", method: "DELETE"))) }

  /// Asks the agent something without stopping it. It reads the whole conversation for that, so it takes its time.
  func aside(_ question: String, in thread: String) async throws -> String {
    struct Answer: Decodable { let answer: String }
    var r = request("\(Self.thread(thread))/aside", method: "POST", body: try JSONEncoder().encode(["question": question]))
    r.timeoutInterval = 180
    let a: Answer = try await Self.decode(data(r))
    return a.answer
  }

  func stop(_ thread: String) async throws { let _: Done = try await post("\(Self.thread(thread))/abort", [String: String]()) }

  /// `kind`: "projects", all of them, or "threads", those that stand beside each other.
  func order(_ kind: String, _ ids: [String]) async throws { let _: Done = try await post("/api/reorder", [kind: ids]) }
  func skills(of project: String) async throws -> [Skill] {
    struct Answer: Decodable { let skills: [Skill] }
    let a: Answer = try await get("/api/skills", ["projectId": project])
    return a.skills
  }

  // MARK: Notifications

  struct PushState: Decodable, Sendable { let available: Bool; let registered: Bool }
  func pushState() async throws -> PushState { try await get("/api/push/app") }
  func registerPush(_ token: String, _ environment: String) async throws { let _: Done = try await post("/api/push/app", ["token": token, "env": environment]) }
  func dropPush() async throws { let _: Done = try await Self.decode(data(request("/api/push/app", method: "DELETE"))) }
  /// Whether the Mac keeps the lock screen up to date. One that does not know of it answers 404.
  func liveServed() async throws -> Bool {
    struct State: Decodable { let available: Bool }
    do { let a: State = try await get("/api/push/app/live"); return a.available } catch BridgeError.server(404, _) { return false }
  }
  func registerLive(_ token: String, _ environment: String) async throws { let _: Done = try await post("/api/push/app/live", ["token": token, "env": environment]) }
  func dropLive() async throws { let _: Done = try await Self.decode(data(request("/api/push/app/live", method: "DELETE"))) }
  func testPush() async throws -> String {
    struct Answer: Decodable { let result: String }
    let a: Answer = try await post("/api/push/app/test", [String: String]())
    return a.result
  }

  // MARK: Bots and what starts by itself

  func bots() async throws -> [Bot] {
    struct Answer: Decodable { let bots: [Bot] }
    let a: Answer = try await get("/api/bots")
    return a.bots
  }
  func bot(_ id: String) async throws -> BotDetail { try await get("/api/bots/\(Self.escaped(id))") }
  private struct Begun: Decodable { struct T: Decodable { let id: String }; let thread: T }
  /// The conversation that is in use, or a first one.
  func openTalk(with bot: String) async throws -> String { let a: Begun = try await post("/api/bots/\(Self.escaped(bot))/open", [String: String]()); return a.thread.id }
  func newTalk(with bot: String) async throws -> String { let a: Begun = try await post("/api/bots/\(Self.escaped(bot))/conversations", [String: String]()); return a.thread.id }
  /// The bot and its first conversation.
  func make(_ bot: NewBot) async throws -> (bot: String, talk: String) {
    struct Made: Decodable { struct One: Decodable { let id: String }; let bot: One; let thread: One }
    let a: Made = try await post("/api/bots", bot)
    return (a.bot.id, a.thread.id)
  }
  /// From the words of the user. Makes nothing.
  func draft(_ text: String, in project: String?) async throws -> BotDraft {
    struct Words: Encodable { let text: String; let project_id: String? }
    var r = request("/api/bots/draft", method: "POST", body: try JSONEncoder().encode(Words(text: text, project_id: project)))
    r.timeoutInterval = 40
    return try await Self.decode(data(r))
  }
  /// Whether the Mac knows drafts and what looks at things by itself. Without words it refuses at once.
  func drafts() async throws -> Bool {
    do { _ = try await draft("", in: nil) } catch BridgeError.server(400, _) { return true } catch BridgeError.server {}
    return false
  }
  func settle(proposal: String, of bot: String, _ how: String) async throws { let _: Done = try await post("/api/bots/\(Self.escaped(bot))/proposals/\(Self.escaped(proposal))", ["action": how]) }
  func dropFlag(_ flag: String, of thread: String) async throws { let _: Done = try await post("\(Self.thread(thread))/decision-flags/dismiss", ["flagId": flag]) }

  func schedules() async throws -> [Schedule] {
    struct Answer: Decodable { let schedules: [Schedule] }
    let a: Answer = try await get("/api/schedules")
    return a.schedules
  }
  func change(schedule: String, on: Bool) async throws {
    let _: Done = try await Self.decode(data(request("/api/schedules/\(Self.escaped(schedule))", method: "PATCH", body: try JSONEncoder().encode(["enabled": on]))))
  }
  /// False when it runs already.
  func run(schedule: String) async throws -> Ran {
    struct Answer: Decodable { let skipped: Bool?; let reason: String? }
    var r = request("/api/schedules/\(Self.escaped(schedule))/run", method: "POST", body: Data("{}".utf8))
    // One that looks at something reads it first.
    r.timeoutInterval = 40
    let a: Answer = try await Self.decode(data(r))
    return a.skipped != true ? .began : a.reason == "nothing_new" ? .nothingNew : .busy
  }
  enum Ran { case began, busy, nothingNew }


  /// What lies in a folder of the Mac. Nil: where projects usually are.
  func folder(_ path: String?) async throws -> MacFolder { try await get("/api/fs/list", path.map { ["dir": $0] } ?? [:]) }
  func add(folder: String, name: String, group: String) async throws { let _: Done = try await post("/api/projects", ["cwd": folder, "name": name, "group_name": group]) }

  /// The CLIs as the Mac tells them, and what it is set to: a new session is to begin with both (Providers.set).
  func providers() async throws -> (all: Providers, set: MacSettings?) {
    async let set = settings()
    let all: Providers = try await get("/api/providers")
    // Without them only of a Mac that does not know them: when they just did not arrive, nothing is begun with another model.
    do { return (all, try await set) } catch BridgeError.server(200, _) { return (all, nil) } catch BridgeError.server(404, _) { return (all, nil) }
  }

  private struct Settings: Decodable { let settings: MacSettings }
  func settings() async throws -> MacSettings { let a: Settings = try await get("/api/settings"); return a.settings }
  /// As they are afterwards.
  func change(_ what: MacSettings.Change) async throws -> MacSettings {
    let a: Settings = try await Self.decode(data(request("/api/settings", method: "PATCH", body: try JSONEncoder().encode(what))))
    return a.settings
  }
  func about() async throws -> MacAbout { try await get("/api/health") }

  /// The new session's id.
  func start(_ what: NewSession) async throws -> String {
    struct Answer: Decodable { struct T: Decodable { let id: String }; let thread: T }
    let a: Answer = try await post("/api/threads", what)
    return a.thread.id
  }

  func change(project: String, _ what: [String: String]) async throws {
    let _: Done = try await Self.decode(data(request("/api/projects/\(Self.escaped(project))", method: "PATCH", body: try JSONEncoder().encode(what))))
  }

  func change(_ thread: String, _ what: [String: String]) async throws {
    guard what["claude_perm_mode"] == nil else { throw BridgeError.refused("권한 방식은 본인 확인을 거쳐야 바꿀 수 있습니다.") }
    try await patch(thread, what)
  }
  func rename(_ thread: String, _ title: String) async throws { try await change(thread, ["title": title]) }
  /// As it is at this moment, and not as the list last told it.
  func now(_ thread: String) async throws -> SessionInfo { let a: SessionDetail = try await get(Self.thread(thread), ["turnLimit": "1", "lean": "1"]); return a.thread }
  /// Less than now needs no look at the phone; more than now is taken only with the proof.
  func narrow(_ session: SessionInfo, to mode: PermMode) async throws {
    guard !mode.goesFurther(than: session.permMode) else { throw BridgeError.refused("권한 방식은 본인 확인을 거쳐야 넓힐 수 있습니다.") }
    try await patch(session.id, ["claude_perm_mode": mode.rawValue])
  }
  func widen(_ proof: WiderProof) async throws {
    switch proof.whose {
    case .session(let id): try await patch(id, ["claude_perm_mode": proof.mode.rawValue])
    case .bot(let id): try await patch(bot: id, proof.mode)
    }
  }
  func narrow(bot: String, from now: PermMode?, to mode: PermMode) async throws {
    guard !mode.goesFurther(than: now) else { throw BridgeError.refused("권한 방식은 본인 확인을 거쳐야 넓힐 수 있습니다.") }
    try await patch(bot: bot, mode)
  }
  private func patch(bot: String, _ mode: PermMode) async throws {
    let _: Done = try await Self.decode(data(request("/api/bots/\(Self.escaped(bot))", method: "PATCH", body: try JSONEncoder().encode(["claude_perm_mode": mode.rawValue]))))
  }

  /// The agent forgets what was said. The conversation stays to be read.
  func forget(_ thread: String) async throws { let _: Done = try await post("\(Self.thread(thread))/reset-session", ["role": "both"]) }
  func act(on card: String, of thread: String, _ what: CardAct) async throws { let _: Done = try await post("\(Self.thread(thread))/surfaces/\(Self.escaped(card))/action", what) }
  func rewind(_ thread: String, to turn: String) async throws -> Rewound { try await post("\(Self.thread(thread))/rewind", ["turnId": turn]) }
  func undoRewind(_ thread: String, _ token: String) async throws { let _: Done = try await post("\(Self.thread(thread))/rewind/undo", ["undoToken": token]) }
  /// Refused as `dirty` when its own copy of the project holds work that is nowhere else, unless `anyway`.
  func delete(_ thread: String, anyway: Bool) async throws {
    let _: Done = try await Self.decode(data(request(Self.thread(thread), anyway ? ["force": "1"] : [:], method: "DELETE")))
  }
  /// The same for all sessions of a folder. A Mac that does not ask yet deletes at once.
  func delete(project: String, anyway: Bool) async throws { let _: Done = try await Self.decode(data(request("/api/projects/\(Self.escaped(project))", anyway ? ["force": "1"] : [:], method: "DELETE"))) }

  private func patch(_ thread: String, _ what: [String: String]) async throws {
    let _: Done = try await Self.decode(data(request(Self.thread(thread), method: "PATCH", body: try JSONEncoder().encode(what))))
  }

  private func change(_ thread: String, _ what: [String: Bool]) async throws {
    let _: Done = try await Self.decode(data(request(Self.thread(thread), method: "PATCH", body: try JSONEncoder().encode(what))))
  }
  func archive(_ thread: String, _ on: Bool = true) async throws { try await change(thread, ["archived": on]) }
  func pin(_ thread: String, _ on: Bool) async throws { try await change(thread, ["pinned": on]) }

  /// Those that were put away, newest first.
  func everyone() async throws -> [SessionInfo] {
    struct Answer: Decodable { let threads: [SessionInfo] }
    let a: Answer = try await get("/api/threads")
    return a.threads
  }
  func archived() async throws -> [SessionInfo] {
    try await everyone().filter(\.archived).sorted { $0.updatedAt > $1.updatedAt }
  }

  func dropQueued(_ message: String, of thread: String) async throws {
    let _: Done = try await Self.decode(data(request("\(Self.thread(thread))/queue/\(Self.escaped(message))", method: "DELETE")))
  }
  func sendQueued(_ message: String, of thread: String) async throws {
    let _: Done = try await post("\(Self.thread(thread))/queue/\(Self.escaped(message))/send", [String: String]())
  }

  /// What the user chose on the Mac for messages to a session that is at work.
  func busyMode() async throws -> BusyMode {
    struct Answer: Decodable { struct S: Decodable { struct G: Decodable { let busySendMode: BusyMode }; let general: G }; let settings: S }
    let a: Answer = try await get("/api/settings")
    return a.settings.general.busySendMode
  }

  // MARK: Answering a session

  private func answer(_ thread: String, _ ask: String, _ option: String?) async throws {
    let _: Done = try await post("\(Self.thread(thread))/permissions/\(Self.escaped(ask))", ["optionId": option])
  }

  func allow(_ ask: Ask, _ proof: OwnerProof) async throws {
    guard proof.askID == ask.id, !ask.isQuestion else { throw BridgeError.refused("확인한 요청과 달라 보내지 않았습니다.") }
    try await answer(ask.threadId, ask.id, proof.optionID)
  }

  func refuse(_ ask: Ask) async throws { try await answer(ask.threadId, ask.id, ask.options.first { $0.refuses }?.optionId) }

  func reply(_ ask: Ask, _ answers: QuestionAnswers) async throws {
    guard ask.isQuestion else { throw BridgeError.refused("질문이 아니라 답을 보내지 않았습니다.") }
    try await answer(ask.threadId, ask.id, String(decoding: JSONEncoder().encode(answers), as: UTF8.self))
  }

  // MARK: Registering

  enum Registration: Sendable, Equatable { case registered, waiting(code: String, seconds: Double), none, refused, later(seconds: Double) }

  private struct RegistrationAnswer: Decodable { let state: String?; let code: String?; let expiresInMs: Double?; let retryInMs: Double? }

  /// Asks for a number. Only when the user wants one: the Mac gives ten an hour.
  func askToRegister() async throws -> Registration {
    let r = request("/api/device-registration", method: "POST", body: Data("{}".utf8))
    let (data, response) = try await raw(r)
    let a = try? JSONDecoder().decode(RegistrationAnswer.self, from: data)
    if response.statusCode == 429 { return .later(seconds: (a?.retryInMs ?? 60_000) / 1000) }
    try Self.check(response, data)
    if a?.state == "registered" { return .registered }
    guard let code = a?.code else { throw BridgeError.server(200, "번호를 받지 못했습니다.") }
    return .waiting(code: code, seconds: (a?.expiresInMs ?? 300_000) / 1000)
  }

  func registration() async throws -> Registration {
    let (data, response) = try await raw(request("/api/device-registration"))
    try Self.check(response, data)
    switch (try? JSONDecoder().decode(RegistrationAnswer.self, from: data))?.state {
    case "registered": return .registered
    case "waiting": return .waiting(code: "", seconds: 0)
    case "refused": return .refused
    default: return .none
    }
  }

  private func raw(_ r: URLRequest) async throws -> (Data, HTTPURLResponse) {
    do {
      let (data, response) = try await session.data(for: r)
      guard let http = response as? HTTPURLResponse else { throw BridgeError.unreachable }
      keepCookies(http)
      return (data, http)
    } catch let e as BridgeError { throw e } catch { if Task.isCancelled { throw CancellationError() }; throw BridgeError.unreachable }
  }

  func forgetKey() {
    key.value = nil
    KeyStore.remove(host: address.url.absoluteString)
  }

  /// For good: whoever goes on with this Mac does it with another client.
  func end() { ended.with { $0 = true; forgetKey() } }

  // MARK: Streams

  /// Events of one session, or of all. Ends with an error when the connection does: the server sends something every
  /// 20 seconds, so silence means it is gone.
  func events(of thread: String?) -> AsyncThrowingStream<[String], Error> {
    var r = request(thread.map { "\(Self.thread($0))/stream" } ?? "/api/events", thread == nil ? [:] : ["lean": "1"])
    r.timeoutInterval = 45
    r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    let task = session.dataTask(with: r)
    return AsyncThrowingStream { continuation in
      task.delegate = StreamReader(continuation) { [weak self] in self?.keepCookies($0) }
      continuation.onTermination = { _ in task.cancel() }
      task.resume()
    }
  }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
}

private final class StreamReader: NSObject, URLSessionDataDelegate, Sendable {
  private let continuation: AsyncThrowingStream<[String], Error>.Continuation
  private let onResponse: @Sendable (HTTPURLResponse) -> Void
  private let parser = Locked(EventParser())

  init(_ c: AsyncThrowingStream<[String], Error>.Continuation, onResponse: @escaping @Sendable (HTTPURLResponse) -> Void) {
    continuation = c
    self.onResponse = onResponse
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
    guard let http = response as? HTTPURLResponse else { return .cancel }
    onResponse(http)
    if http.statusCode == 200 {
      // Tells the reader that the connection stands, before anything happens in the session.
      continuation.yield([])
      return .allow
    }
    switch http.statusCode {
    case 401: continuation.finish(throwing: BridgeError.unregistered)
    case 403: continuation.finish(throwing: BridgeError.refused(BridgeClient.notAdmitted))
    default: continuation.finish(throwing: BridgeError.server(http.statusCode, "맥이 요청을 처리하지 못했습니다(\(http.statusCode))."))
    }
    return .cancel
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    let events = parser.with { $0.feed(data) }
    if !events.isEmpty { continuation.yield(events) }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) { continuation.finish(throwing: BridgeError.unreachable) }
}

/// A value several threads use.
final class Locked<T: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: T
  init(_ value: T) { stored = value }
  var value: T {
    get { lock.withLock { stored } }
    set { lock.withLock { stored = newValue } }
  }
  func with<R>(_ body: (inout T) -> R) -> R { lock.withLock { body(&stored) } }
}
