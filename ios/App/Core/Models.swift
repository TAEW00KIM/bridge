import Foundation

// What the server sends (server/types.ts). Only the fields the app shows, and nothing that must be there but could be
// missing in another version: an unknown value must not empty the whole list.

struct Project: Decodable, Equatable, Sendable {
  let id: String
  let name: String
  let cwd: String?
  var group: String?
  enum CodingKeys: String, CodingKey { case id, name, cwd, group = "group_name" }
}

struct SessionInfo: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let projectID: String
  var title: String
  var provider: String?
  var model: String?
  var pinned: Bool
  var archived: Bool
  var effort: String?
  var parentID: String?
  var botID: String?
  var updatedAt: String
  var running: Bool
  var waiting: Bool
  var queued: [QueuedMessage]
  var startedAt: String?
  /// What it does at this moment, as the server puts it.
  var doing: String?
  /// Its own copy of the project, when it has one.
  var worktree: String?
  /// The agent has a conversation of its own for it, which can be made shorter.
  var spoken: Bool
  var permMode: PermMode?

  enum Keys: String, CodingKey {
    case id, title, pinned, archived, running, waitingApproval, queued, liveTool
    case projectID = "project_id", provider = "primary_provider", model = "primary_model", botID = "bot_id", updatedAt = "updated_at"
    case effort = "primary_effort", parentID = "parent_thread_id", startedAt = "runStartedAt", worktree = "worktree_path", sid = "primary_sid", permMode = "claude_perm_mode"
  }
  private struct Tool: Decodable { let summary: String }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    id = try c.decode(String.self, forKey: .id)
    projectID = try c.decodeIfPresent(String.self, forKey: .projectID) ?? ""
    title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
    provider = try? c.decodeIfPresent(String.self, forKey: .provider)
    model = try? c.decodeIfPresent(String.self, forKey: .model)
    pinned = ((try? c.decodeIfPresent(Int.self, forKey: .pinned)) ?? 0) == 1
    archived = ((try? c.decodeIfPresent(Int.self, forKey: .archived)) ?? 0) == 1
    effort = try? c.decodeIfPresent(String.self, forKey: .effort)
    parentID = try? c.decodeIfPresent(String.self, forKey: .parentID)
    permMode = ((try? c.decodeIfPresent(String.self, forKey: .permMode)) ?? nil).flatMap(PermMode.init)
    startedAt = try? c.decodeIfPresent(String.self, forKey: .startedAt)
    doing = (try? c.decodeIfPresent(Tool.self, forKey: .liveTool))?.summary
    worktree = try? c.decodeIfPresent(String.self, forKey: .worktree)
    spoken = ((try? c.decodeIfPresent(String.self, forKey: .sid)) ?? nil) != nil
    botID = try? c.decodeIfPresent(String.self, forKey: .botID)
    updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    running = (try? c.decodeIfPresent(Bool.self, forKey: .running)) ?? false
    waiting = (try? c.decodeIfPresent(Bool.self, forKey: .waitingApproval)) ?? false
    queued = (try? c.decodeIfPresent([QueuedMessage].self, forKey: .queued)) ?? []
  }
}

struct QueuedMessage: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let prompt: String
  /// "user", a messenger, or "session". An older server does not say it.
  var source: String?
  var sourceThreadId: String?
  var typed: Bool { [nil, "user", "slack", "telegram"].contains(source) }
}

struct BoardItem: Decodable, Equatable, Sendable, Identifiable {
  struct Last: Decodable, Equatable, Sendable {
    let role: String
    let status: String
    let snippet: String
    let createdAt: String
    enum CodingKeys: String, CodingKey { case role, status, snippet, createdAt = "created_at" }
  }
  let thread: SessionInfo
  let project: Project?
  var pendingPermissions: [Ask]
  let lastTurn: Last?
  /// What the user had asked for, while the session waits for an answer.
  let lastPrompt: String?
  /// Of the folder it works in, while it waits for an answer.
  let branch: String?
  var id: String { thread.id }
  var folder: String? { thread.worktree ?? project?.cwd }
  /// Where a command would run: the folder and its branch.
  var place: [String]? { folder.map { [$0.replacing(/^\/Users\/[^\/]+/, with: "~")] + (branch.map { ["\($0) 브랜치"] } ?? []) } }
}

struct Board: Decodable, Sendable { let items: [BoardItem] }

struct ToolEvent: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let name: String
  let summary: String
  let status: String
}

struct Attachment: Equatable, Sendable, Identifiable {
  static let sent = "/api/uploads/"
  let path: String
  let name: String
  var id: String { path }
  var isImage: Bool { FileKind.isImage(name) }
}

struct Turn: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let role: String
  let provider: String?
  let model: String?
  let prompt: String
  var response: String
  var toolEvents: String
  var toolCount: Int
  var toolErrors: Int
  var hasThinking: Bool
  var status: String
  let createdAt: String
  let sourceThreadID: String?
  let sourceKind: String?

  var running: Bool { status == "running" }

  enum Keys: String, CodingKey {
    case id, role, provider, model, prompt, response, status
    case toolEvents = "tool_events_json", toolCount = "tool_count", toolErrors = "tool_errors", hasThinking = "has_thinking"
    case createdAt = "created_at", sourceThreadID = "source_thread_id", sourceKind = "source_kind"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    id = try c.decode(String.self, forKey: .id)
    role = try c.decode(String.self, forKey: .role)
    provider = try c.decodeIfPresent(String.self, forKey: .provider)
    model = try c.decodeIfPresent(String.self, forKey: .model)
    prompt = try c.decodeIfPresent(String.self, forKey: .prompt) ?? ""
    response = try c.decodeIfPresent(String.self, forKey: .response) ?? ""
    toolEvents = try c.decodeIfPresent(String.self, forKey: .toolEvents) ?? "[]"
    toolCount = try c.decodeIfPresent(Int.self, forKey: .toolCount) ?? 0
    toolErrors = try c.decodeIfPresent(Int.self, forKey: .toolErrors) ?? 0
    hasThinking = try c.decodeIfPresent(Bool.self, forKey: .hasThinking) ?? false
    status = try c.decodeIfPresent(String.self, forKey: .status) ?? "done"
    createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    sourceThreadID = try c.decodeIfPresent(String.self, forKey: .sourceThreadID)
    sourceKind = try c.decodeIfPresent(String.self, forKey: .sourceKind)
  }

  /// For tests and for text the server has not confirmed.
  init(id: String, role: String, prompt: String = "", response: String = "", status: String = "done", toolEvents: String = "[]", toolCount: Int = 0, toolErrors: Int = 0, createdAt: String = "", sourceThreadID: String? = nil, sourceKind: String? = nil) {
    self.id = id; self.role = role; provider = nil; model = nil; self.prompt = prompt; self.response = response
    self.toolEvents = toolEvents; self.toolCount = toolCount; self.toolErrors = toolErrors; hasThinking = false
    self.status = status; self.createdAt = createdAt; self.sourceThreadID = sourceThreadID; self.sourceKind = sourceKind
  }

  var tools: [ToolEvent] { (try? JSONDecoder().decode([ToolEvent].self, from: Data(toolEvents.utf8))) ?? [] }
}

struct SessionDetail: Decodable, Sendable {
  let thread: SessionInfo
  let project: Project?
  let turns: [Turn]
  let hasMoreTurns: Bool
  let pendingPermissions: [Ask]
  var interruption: Cut?
  var links: [SessionLink]?
  var surfaces: [Card]?
}

/// What a session did with another one: started it, wrote to it, or put it away.
struct SessionLink: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let turn: String?
  let action: String
  let to: String
  let title: String?
  let queued: Int?
  let position: Int?
  let deliveredAt: String?
  enum CodingKeys: String, CodingKey { case id, action, queued, position, turn = "turn_id", to = "target_thread_id", title = "target_title", deliveredAt = "delivered_at" }

  /// As on the Mac (src/components/ThreadView.tsx, SessionLinkLines). `name`: what the session is called now.
  func said(_ name: String?) -> String {
    let name = name ?? title.flatMap { $0.isEmpty ? nil : $0 } ?? "삭제된 세션"
    switch action {
    case "spawn": return "새 세션 \(name) 띄움"
    case "close": return "\(name) 닫음"
    default:
      guard queued ?? 0 > 0 else { return "\(name)에 보냄" }
      return "\(name)에 보냄, \(deliveredAt != nil ? "전달됨" : position.map { $0 > 0 ? "대기 \($0)번으로 들어감" : "대기로 들어감" } ?? "대기로 들어감")"
    }
  }
}

/// A conversation that was taken back to an earlier message. The Mac keeps what was removed for a quarter of an hour.
struct Rewound: Decodable, Sendable {
  let undoToken: String
  let removedCount: Int
}

/// How far Claude may go without asking, said as on the Mac (src/utils/permModes.ts). From the least to the most.
enum PermMode: String, CaseIterable, Sendable {
  case plan, dontAsk, acceptEdits, auto, bypassPermissions
  var said: String {
    switch self {
    case .plan: "계획만 (읽고 계획만 세움, 바꾸지 않음)"
    case .dontAsk: "허용 목록만 (나머지는 묻지 않고 거부)"
    case .acceptEdits: "편집은 허용 (파일 편집은 바로, 나머지는 묻기)"
    case .auto: "자동 (안전 검사 후 실행, 묻지 않음)"
    case .bypassPermissions: "권한 무시 (검사 없이 모두 실행)"
    }
  }
  var name: String { said.components(separatedBy: " (")[0] }
  /// What is not known counts as the least: then every change is one that lets it go further.
  func goesFurther(than now: PermMode?) -> Bool {
    let order = Self.allCases
    return order.firstIndex(of: self)! > (now.flatMap(order.firstIndex) ?? -1)
  }
}

struct TurnPage: Decodable, Sendable {
  let turns: [Turn]
  let hasMoreTurns: Bool
}

struct TurnRest: Decodable, Sendable {
  struct Body: Decodable, Equatable, Sendable {
    let thinking: String
    let toolEvents: String
    enum CodingKeys: String, CodingKey { case thinking = "thinking_text", toolEvents = "tool_events_json" }
  }
  let turn: Body
}

/// A file of the Mac as the server reads it out: the text itself, or only its kind when it has none.
struct MacFile: Decodable, Sendable {
  let kind: String
  let content: String
  let truncated: Bool?
  let absPath: String?
}

struct UploadedFile: Decodable, Sendable { let path: String }

struct SendResult: Decodable, Sendable {
  let queued: Bool?
  let position: Int?
}

/// Something the session waits for: leave to run a tool, or an answer to its questions.
struct Ask: Decodable, Equatable, Sendable, Identifiable {
  struct Option: Decodable, Equatable, Sendable, Identifiable {
    let optionId: String
    let label: String
    let kind: String
    var id: String { optionId }

    /// Whatever is not plainly a refusal counts as leave to go on, so that a new kind is not let through unseen.
    var refuses: Bool { kind.hasPrefix("reject") || kind.hasPrefix("deny") }
    /// The server names it allow_once_secondary when it puts "the whole turn" in front of it.
    var onlyOnce: Bool { kind == "allow_once" || kind == "allow_once_secondary" }
    /// The label with its reach in plain words: it holds for this session until the answer that runs now has ended.
    var said: String {
      guard let m = label.wholeMatch(of: /이 턴 (.+) 모두 허용/) else { return label }
      return "이번 답이 끝날 때까지 이 세션의 \(m.1 == "bash" ? "명령" : String(m.1)) 모두 허용"
    }
  }
  struct Question: Decodable, Equatable, Sendable, Identifiable {
    struct Choice: Decodable, Equatable, Sendable, Identifiable {
      let value: String
      let label: String
      let description: String?
      var id: String { value }
    }
    let id: String
    let header: String?
    let question: String
    let multiSelect: Bool
    let options: [Choice]
    let allowOther: Bool?
  }
  let id: String
  let threadId: String
  let kind: String?
  let toolName: String
  let title: String
  let detail: String?
  let command: String?
  let options: [Option]
  let questions: [Question]?
  let createdAt: String

  var isQuestion: Bool { kind == "question" }
  var once: Option? { options.first(where: \.onlyOnce) }
  /// Each command of a chain on a line of its own: broken anywhere, "&& git" stood at the end of a line and "push" was
  /// overlooked on the next.
  static func steps(_ command: String) -> String { command.replacing(/\s(&&|\|\|)\s(?=\S)/) { " \($0.output.1)\n" } }

  /// Leave that reaches further, or of a kind this app does not know.
  var further: [Option] { options.filter { !$0.refuses && !$0.onlyOnce } }

  /// What there is to know besides the command. The server sends the tool's input as JSON: its command is already on
  /// the screen, everything else is kept, line by line. Text of any other form stays as it is.
  var besides: String {
    guard let detail, !detail.isEmpty, detail != command else { return "" }
    guard let command, let input = (try? JSONSerialization.jsonObject(with: Data(detail.utf8))) as? [String: Any], input["command"] as? String == command else { return detail }
    return input.filter { $0.key != "command" }.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value)" }.joined(separator: "\n")
  }
}

/// Answers in the form the adapters read (`__bridge_answers__`).
struct QuestionAnswers: Encodable, Equatable, Sendable {
  struct One: Encodable, Equatable, Sendable {
    var selected: [String] = []
    var other = ""
    var isEmpty: Bool { selected.isEmpty && other.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  }
  var byQuestion: [String: One] = [:]

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: Key.self)
    try c.encode(byQuestion, forKey: .answers)
  }
  enum Key: String, CodingKey { case answers = "__bridge_answers__" }

  func complete(for questions: [Ask.Question]) -> Bool { questions.allSatisfy { !(byQuestion[$0.id]?.isEmpty ?? true) } }
}

enum ServerDate {
  static func parse(_ s: String) -> Date? { try? Date(s, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }
}

struct ModelChoice: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let label: String
}

/// The CLIs of the Mac with their models, and the one that is taken when nothing is said.
struct Providers: Decodable, Sendable {
  struct One: Decodable, Sendable {
    let id: String
    let models: [ModelChoice]
    /// With what the Mac was set to, where that is known (BridgeClient.providers).
    var defaultModel: String?
    /// The one the Mac takes by itself.
    var newest: String?
    var newestModel: ModelChoice? { newest.flatMap { id in models.first { $0.id == id } } }
    var name: String?
    var installed: Bool?
    var usualModel: ModelChoice? { defaultModel.map { id in models.first { $0.id == id } ?? ModelChoice(id: id, label: id) } ?? models.first }
  }
  var providers: [One]
  var defaultProvider: String?

  /// The list tells what the Mac would take by itself, not what it was set to.
  func set(as settings: MacSettings) -> Providers {
    var next = self
    for i in next.providers.indices {
      let one = providers[i], own = one.defaultModel, model = settings.models[one.id] ?? ""
      next.providers[i].newest = own
      next.providers[i].defaultModel = model.isEmpty || model == MacSettings.auto ? own : model
    }
    if settings.general.defaultProvider != MacSettings.auto { next.defaultProvider = settings.general.defaultProvider }
    return next
  }

  /// What the Mac calls "기본 단독".
  func usual(in project: String) -> NewSession {
    guard let one = usualOne, let model = one.defaultModel ?? one.models.first?.id else { return NewSession(project_id: project) }
    return Self.with(one, model, in: project)
  }
  var usualOne: One? { providers.first { $0.id == defaultProvider } }
  static func with(_ one: One, _ model: String, in project: String) -> NewSession {
    NewSession(project_id: project, primary_provider: one.id, primary_model: model, primary_effort: one.id == "claude" ? "medium" : "high")
  }
}

/// Named as the server reads them. What is left out the Mac chooses.
struct NewSession: Encodable, Equatable, Sendable {
  let project_id: String
  var mode = "single"
  var auto_verify = false
  var primary_provider: String?
  var primary_model: String?
  var primary_effort: String?
  /// In a copy of the project of its own.
  var use_worktree: Bool?
}

/// The folder of a session as git sees it.
struct GitState: Decodable, Sendable {
  let isGit: Bool
  let branch: String
  let changedFiles: [String]
  let diff: String
  let truncated: Bool
  /// Git did not answer: only the mark of a cut has come, and what was changed is not known.
  var unread: Bool { truncated && diff.replacing("... (truncated)", with: "").allSatisfy(\.isWhitespace) }
}

struct UsageLimits: Decodable, Sendable {
  struct Window: Decodable, Sendable { let remainingPct: Double; let resetsAt: String? }
  let status: String
  let fiveHour: Window?
  let weekly: Window?
  let fetchedAt: String?
  /// With and without parts of a second, with Z and with an offset.
  static func date(_ s: String) -> Date? { ServerDate.parse(s) ?? (try? Date(s, strategy: .iso8601)) }
}

enum Effort: String, CaseIterable, Identifiable {
  case low, medium, high, xhigh, max
  var id: String { rawValue }
  var name: String {
    switch self {
    case .low: "낮음"
    case .medium: "보통"
    case .high: "높음"
    case .xhigh: "아주 높음"
    case .max: "최대"
    }
  }
}
