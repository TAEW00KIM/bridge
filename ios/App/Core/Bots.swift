import Foundation

/// A bot as the list tells it. Missing in the answer of an older server: then there are none.
struct Bot: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let name: String
  let mark: String?
  let about: String?
  let home: String?
  let running: Bool?
  let needs: Int?
  /// Its mark goes before the name only as a picture: a letter would be read as part of it.
  var called: String {
    guard let mark, let first = mark.unicodeScalars.first, first.properties.isEmojiPresentation || first.properties.isEmoji && mark.unicodeScalars.contains("\u{FE0F}") else { return name }
    return "\(mark) \(name)"
  }
  /// The first of its schedules that comes.
  struct Next: Decodable, Equatable, Sendable { let name: String; let at: String }
  /// What a schedule had to tell, or why it failed.
  struct Result: Decodable, Equatable, Sendable, Identifiable {
    let id: String
    let name: String
    let at: String
    let result: String
    let text: String
    let threadId: String?
  }
  var next: Next?
  /// Newest first. Nil from a Mac that does not tell.
  var recent: [Result]?
  enum CodingKeys: String, CodingKey { case id, name, mark, about, home = "home_thread_id", running, needs, next, recent }
}

struct BotDetail: Decodable, Sendable {
  struct Need: Decodable, Sendable, Identifiable {
    let id: String
    /// "permission", "question", "flag" or "review".
    let kind: String
    let threadId: String
    let threadTitle: String
    let title: String
    let request: Ask?
  }
  /// What the bot wants to write down about itself or the user.
  struct Proposal: Decodable, Sendable, Identifiable {
    let id: String
    let file: String
    let note: String?
    let before: String?
    let next: String?
    let error: String?

    var title: String {
      // As on the Mac (src/components/BotPanel.tsx).
      let gone = (next ?? "").isEmpty
      switch file {
      case "memory": return "기억에 적기"
      case "values": return "내 값 바꾸기"
      case "user": return "사용자 정보에 적기(모든 봇이 봄)"
      case "role": return "역할 바꾸기"
      case _ where file.hasPrefix("skill:"): return "스킬 \(file.dropFirst(6)) \(gone ? "지우기" : "적기")"
      default: return file
      }
    }
    /// Lines it takes out and puts in, as on the Mac (src/utils/botText.ts).
    var changes: (gone: [String], added: [String]) {
      func lines(_ s: String?) -> [String] { (s ?? "").components(separatedBy: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty } }
      var left = lines(before)
      var added: [String] = []
      for line in lines(next) { if let i = left.firstIndex(of: line) { left.remove(at: i) } else { added.append(line) } }
      return (left, added)
    }
  }
  struct Work: Decodable, Sendable, Identifiable {
    let threadId: String
    let title: String
    let projectName: String
    let state: String
    let updatedAt: String
    var id: String { threadId }

    var said: String {
      switch state {
      case "waiting": "확인 기다림"
      case "running": "일하는 중"
      case "error": "오류로 멈춤"
      case "stopped": "멈춤"
      case "new": "시작 전"
      default: ServerDate.parse(updatedAt).map { "\(Say.ago($0)) 끝남" } ?? "끝남"
      }
    }
  }
  struct Talk: Decodable, Sendable, Identifiable {
    let threadId: String
    let title: String
    let current: Bool
    let updatedAt: String
    let firstMessage: String
    var id: String { threadId }
  }
  struct Kept: Decodable, Sendable {
    let provider: String?
    let mode: String?
    enum CodingKeys: String, CodingKey { case provider, mode = "claude_perm_mode" }
    var permMode: PermMode? { mode.flatMap(PermMode.init) }
  }
  var bot: Kept?
  let role: String?
  let needs: [Need]
  let proposals: [Proposal]
  let tasks: [Work]
  let schedules: [Schedule]
  let conversations: [Talk]
}

/// Something that starts by itself. Said as on the Mac (src/utils/botText.ts): change both together.
struct Schedule: Decodable, Equatable, Sendable, Identifiable {
  let id: String
  let name: String
  let project: String
  let bot: String?
  let prompt: String
  let every: Int
  let at: String?
  let days: String?
  let from: String?
  let to: String?
  let conditions: String?
  let result: String?
  let note: String?
  let on: Int
  let last: String?
  enum CodingKeys: String, CodingKey {
    case id, name, prompt, days, conditions
    case project = "project_id", bot = "bot_id", every = "interval_minutes", at = "daily_time", from = "window_start", to = "window_end"
    case result = "last_result", note = "last_note", on = "enabled", last = "last_run_at"
  }
  var enabled: Bool { on == 1 }

  var when: String { Self.said(at: at, every: every, days: days, from: from, to: to) }
  static func said(at: String?, every: Int, days: String?, from: String?, to: String?) -> String {
    let on = said(days)
    if let at { return "\(on.isEmpty ? "매일" : on) \(at)" }
    let step = every % 60 == 0 ? "\(every / 60)시간마다" : "\(every)분마다"
    let hours = from.flatMap { f in to.map { "\(f)부터 \($0)까지" } } ?? ""
    return [on, hours, step].filter { !$0.isEmpty }.joined(separator: " ")
  }
  static func said(_ days: String?) -> String {
    switch days {
    case nil, "": return ""
    case "1,2,3,4,5": return "평일"
    case "6,7": return "주말"
    default:
      let names = ["월", "화", "수", "목", "금", "토", "일"]
      return days!.split(separator: ",").compactMap { Int($0) }.filter { (1...7).contains($0) }.map { names[$0 - 1] }.joined(separator: ", ")
    }
  }
  var only: String {
    let parts = (conditions ?? "").split(separator: ",")
    return [parts.contains("active") ? "최근 10분 안에 맥을 썼을 때만" : nil, parts.contains("commits") ? "지난번 뒤로 새 커밋이 있을 때만" : nil].compactMap(\.self).joined(separator: ", ")
  }
  var failed: Bool { result == "failed" }
  var outcome: String { failed ? "실패: \(note ?? "")" : result == "quiet" ? "새로 알릴 것이 없었습니다" : note ?? "" }
}

/// Folders of the Mac, to choose one for a new project.
struct MacFolder: Decodable, Sendable {
  struct Entry: Decodable, Sendable, Identifiable {
    let name: String
    let path: String
    let isGit: Bool
    var id: String { path }
  }
  let current: String
  let parent: String?
  let entries: [Entry]
}
