import Foundation

/// Work that was cut off, and what comes of it. Said as on the Mac (src/components/CutLine.tsx): change both together.
struct Cut: Decodable, Equatable, Sendable {
  let reason: String
  let state: String
  let why: String?
  let tool: String?
  /// In milliseconds, 0 when there is no time for it.
  let due: Double
  enum CodingKeys: String, CodingKey { case reason, state, why, tool, due = "due_at" }

  var waits: Bool { state == "waiting" }
  var action: String { waits ? "지금 잇기" : why == "tool" ? "확인하고 잇기" : "이어 하기" }

  func said(now: Date = .now) -> String { [cause, next(now)].filter { !$0.isEmpty }.joined(separator: " ") }

  private var cause: String {
    switch reason {
    case "network": "연결이 끊겨 작업이 멈췄습니다."
    case "limit": "사용량 한도에 걸려 작업이 멈췄습니다."
    case "exit": "실행하던 프로그램이 꺼져 작업이 멈췄습니다."
    default: "앱이 다시 시작되어 작업이 멈췄습니다."
    }
  }

  private func next(_ now: Date) -> String {
    let at = Date(timeIntervalSince1970: due / 1000)
    let hour = at.formatted(.dateTime.locale(Locale(identifier: "ko_KR")).hour().minute())
    let time = Calendar.current.isDate(at, inSameDayAs: now) ? hour : at.formatted(.dateTime.locale(Locale(identifier: "ko_KR")).month().day().hour().minute())
    if waits {
      if due == 0 { return "앞의 실행이 아직 끝나지 않아, 끝나는 대로 이어 갑니다." }
      return at.timeIntervalSince(now) < 60 ? "곧 저절로 이어 갑니다." : "\(time)에 저절로 이어 갑니다."
    }
    switch why {
    case "tool": return tool.flatMap { $0.isEmpty ? nil : "이 작업을 하던 중이라 끝났는지 알 수 없습니다: \($0)" } ?? "앞의 실행이 아직 남아 있는지 알 수 없습니다."
    case "approval": return "승인이나 답을 기다리던 중이었습니다."
    case "again": return "두 번 이어 봤지만 또 멈췄습니다."
    case "old": return "멈춘 지 오래되어 저절로 잇지 않았습니다."
    case "limit": return at > now ? "한도는 \(time)에 풀립니다." : "한도가 언제 풀리는지 알 수 없습니다."
    case "no-session": return "에이전트에 남은 대화가 없어 한 일을 다시 확인해야 합니다."
    default: return ""
    }
  }
}
