import Foundation

/// One line of the conversation list. An answer is many rows, one per paragraph: a long one is drawn piece by piece
/// while scrolling, and while it arrives only its last piece is drawn again.
struct ChatRow: Identifiable, Equatable, Sendable {
  enum Kind: Equatable, Sendable {
    case day(Date)
    /// Written by the user: here, on the Mac, or in a messenger. Nothing else is drawn like this.
    case user(text: String, attachments: [Attachment])
    case sent(Sent)
    /// Not confirmed by the Mac yet.
    case outgoing(Outgoing)
    case note(String)
    case report(ChildReport)
    /// What it did with another session, and that one when there is a way to it.
    case went(String, to: String?)
    case card(Card)
    case speaker(String)
    case block(MDBlock)
    case tools(turnID: String, count: Int, errors: Int, live: ToolEvent?, open: Bool = false)
    case step(ToolEvent)
    case allSteps(Int)
    case thought(String)
    case failed(String)
    /// Nothing to show yet, since when.
    case thinking(Date?)
    /// `from`: another session has sent it, and not the user.
    case queued(QueuedMessage, from: Sent? = nil)
    /// Closed without an answer. `last`: the user has said nothing since.
    case expired(String, last: Bool)
  }
  let id: String
  let kind: Kind
  /// For copying the whole answer from any of its rows.
  var turnID = ""
}

/// What goes along with a message: a file by its name, or a picture, which has none.
struct Enclosed: Equatable, Sendable {
  let data: Data
  var name: String?
}

struct Outgoing: Identifiable, Equatable, Sendable {
  enum State: Equatable, Sendable { case sending, failed(String) }
  let id: String
  let text: String
  let pictures: [Enclosed]
  var uploaded: [String] = []
  var state: State = .sending
  /// The user's turns that were there when it was written.
  var before: Set<String> = []
}

struct ChildReport: Equatable, Sendable {
  let title: String
  let status: String
  let more: Int
  let body: String
  /// The session it speaks of, or that sent it.
  var from: String?

  /// The report as the server writes it for the agent (server/parent-report.ts), cut down to what the child said.
  static func parse(_ prompt: String) -> ChildReport? {
    var title = "", status = "", from = "", body: [String] = [], items = 0
    for line in prompt.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
      if line.hasPrefix("- 세션: "), let end = line.range(of: " (threadId: ") {
        items += 1
        if items == 1 {
          title = String(line[line.index(line.startIndex, offsetBy: 6)..<end.lowerBound])
          from = String(line[end.upperBound...].prefix { $0 != ")" && $0 != "," })
        } else { body += ["", "**" + String(line[line.index(line.startIndex, offsetBy: 6)..<end.lowerBound]) + "**", ""] }
        continue
      }
      guard items > 0 else { continue }
      if line.hasPrefix("  상태: ") { if items == 1 { status = String(line.dropFirst(6)) }; continue }
      if ["  최종 응답 앞부분:", "  대기 중인 요청:", "  만료된 요청:"].contains(line) { continue }
      body.append(line.hasPrefix("    ") ? String(line.dropFirst(4)) : line.trimmingCharacters(in: .whitespaces))
    }
    guard items > 0 else { return nil }
    return ChildReport(title: title, status: status, more: items - 1, body: body.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), from: from.isEmpty ? nil : from)
  }
}

/// Stands at the user's place in the conversation, but came from somewhere else.
struct Sent: Equatable, Sendable {
  enum Kind: Equatable, Sendable { case session, report, schedule }
  var kind: Kind
  /// The session it came from.
  var from: String?
  var name: String?
  let text: String
  var files: [Attachment] = []

  /// As on the Mac (MessageSourceLine in src/components/ThreadView.tsx).
  var line: String {
    switch kind {
    case .session: name.map { "\($0)에서 보냄" } ?? "다른 세션에서 보냄"
    case .report: "하위 세션 \(name.map { "\($0) " } ?? "")보고"
    case .schedule: "예약에서 보냄"
    }
  }

  /// The words the server puts before it for the agent (server/untrusted.ts). They are not kept with the message; should
  /// they come along all the same, they are not for the reader.
  static func bare(_ text: String) -> String {
    guard let head = text.prefixMatch(of: /\[(상위|다른) 세션 "[^\n]*사용자가 직접 쓴 글이[^\n]*\]\s*/) else { return text }
    return String(text[head.range.upperBound...])
  }
}

enum ChatRows {
  /// `blocks`: the parsed answer, when the caller parses it piece by piece.
  /// `asks`: it waits for the user. What it wants to do is then shown with the question, not as something it does.
  static func rows(of turn: Turn, blocks: [MDBlock]? = nil, asks: Bool = false) -> [ChatRow] {
    switch turn.role {
    case "user": return user(turn)
    case "system":
      if turn.prompt == "/expired" { return [ChatRow(id: "\(turn.id)#note", kind: .expired(turn.response, last: false), turnID: turn.id)] }
      let text = systemText(turn)
      return text.isEmpty ? [] : [ChatRow(id: "\(turn.id)#note", kind: .note(text), turnID: turn.id)]
    default: return answer(turn, blocks ?? Markdown.blocks(turn.response), asks)
    }
  }

  private static func user(_ turn: Turn) -> [ChatRow] {
    var rows: [ChatRow] = []
    let (text, files) = attachments(turn)
    func sent(_ kind: Sent.Kind, _ text: String) -> [ChatRow] {
      [ChatRow(id: "\(turn.id)#sent", kind: .sent(Sent(kind: kind, from: turn.sourceThreadID, text: text, files: files)), turnID: turn.id)]
    }
    switch turn.sourceKind {
    case nil: break
    case "slack": rows.append(ChatRow(id: "\(turn.id)#from", kind: .note("Slack에서 옴"), turnID: turn.id))
    case "telegram": rows.append(ChatRow(id: "\(turn.id)#from", kind: .note("텔레그램에서 옴"), turnID: turn.id))
    case "resume": return [ChatRow(id: "\(turn.id)#from", kind: .note("끊긴 작업을 이어 갑니다"), turnID: turn.id)]
    case "child_report":
      if let report = ChildReport.parse(turn.prompt) { return [ChatRow(id: "\(turn.id)#report", kind: .report(report), turnID: turn.id)] }
      // Its first lines are written for the agent.
      return sent(.report, text.range(of: "\n\n").map { String(text[$0.upperBound...]) } ?? text)
    case "schedule": return sent(.schedule, text)
    // Also of a kind this app does not know: what the user did not write must not look like their words.
    default: return sent(.session, Sent.bare(text))
    }
    rows.append(ChatRow(id: "\(turn.id)#text", kind: .user(text: text, attachments: files), turnID: turn.id))
    return rows
  }

  private static func answer(_ turn: Turn, _ blocks: [MDBlock], _ asks: Bool) -> [ChatRow] {
    var rows: [ChatRow] = []
    if turn.role == "verifier" { rows.append(ChatRow(id: "\(turn.id)#who", kind: .speaker("검증"), turnID: turn.id)) }
    let tools = turn.running ? turn.tools.filter { !asks || $0.status != "running" } : []
    let count = turn.running ? tools.count : turn.toolCount
    if count > 0 || !turn.running && turn.hasThinking {
      let live = turn.running && !asks ? tools.last { $0.status == "running" } ?? tools.last : nil
      rows.append(ChatRow(id: "\(turn.id)#tools", kind: .tools(turnID: turn.id, count: count, errors: turn.running ? tools.count { $0.status == "error" } : turn.toolErrors, live: live), turnID: turn.id))
    }
    if turn.running, !asks, count == 0, blocks.isEmpty { rows.append(ChatRow(id: "\(turn.id)#wait", kind: .thinking(ServerDate.parse(turn.createdAt)), turnID: turn.id)) }
    for (i, block) in blocks.enumerated() {
      rows.append(ChatRow(id: "\(turn.id)#\(i)", kind: .block(block), turnID: turn.id))
    }
    if turn.status == "error", turn.response.isEmpty { rows.append(ChatRow(id: "\(turn.id)#end", kind: .failed("오류로 끝났습니다"), turnID: turn.id)) }
    if turn.status == "aborted" { rows.append(ChatRow(id: "\(turn.id)#end", kind: .failed("멈췄습니다"), turnID: turn.id)) }
    return rows
  }

  static func attachments(_ turn: Turn) -> (String, [Attachment]) {
    struct Item: Decodable { let kind: String?; let path: String?; let name: String?; let url: String? }
    // What was sent lies in the server's own folder, which the way to other files does not reach.
    func place(_ i: Item) -> String? { i.url?.hasPrefix(Attachment.sent) == true ? i.url : i.path }
    var files = ((try? JSONDecoder().decode([Item].self, from: Data(turn.toolEvents.utf8))) ?? [])
      .filter { $0.kind == "attachment" }.compactMap { i in place(i).map { Attachment(path: $0, name: i.name ?? ($0 as NSString).lastPathComponent) } }
    var text = turn.prompt
    if let at = text.range(of: "[첨부 파일", options: .backwards) {
      let list = text[at.lowerBound...].components(separatedBy: "\n").dropFirst().filter { $0.hasPrefix("- ") }
      if !list.isEmpty {
        if files.isEmpty { files = list.map { let p = String($0.dropFirst(2)); return Attachment(path: p, name: (p as NSString).lastPathComponent) } }
        text = String(text[..<at.lowerBound])
      }
    }
    return (text.trimmingCharacters(in: .whitespacesAndNewlines), files)
  }

  /// Come by themselves, in the user's place.
  static let notTyped: Set<String> = ["child_report", "resume", "schedule"]

  /// The request that can still be asked for again.
  static func lastExpired(_ turns: [Turn]) -> String? {
    for turn in turns.reversed() {
      if turn.role == "user", !notTyped.contains(turn.sourceKind ?? "") { return nil }
      if turn.role == "system", turn.prompt == "/expired" { return turn.id }
      if turn.role == "system", turn.prompt == "/clear" { return nil }
    }
    return nil
  }

  /// The same words as in the web app (src/utils/askAgain.ts).
  static func askAgain(_ note: String) -> String { "답이 없어 닫힌 요청을 다시 해 주세요. 이번에는 바로 답하겠습니다.\n\n\(note)" }

  private static func systemText(_ turn: Turn) -> String {
    switch turn.prompt {
    case "/clear": return "여기서 문맥을 비웠습니다"
    case "/compact": return "대화를 요약했습니다"
    default: return turn.response.isEmpty ? turn.prompt : turn.response
    }
  }
}
