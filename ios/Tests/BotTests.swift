import Foundation
import Testing
@testable import BridgePhone

/// The words are those of src/utils/botText.ts.
struct BotTests {
  private func schedule(_ what: [String: Any]) throws -> Schedule {
    let all = ["id": "s", "name": "아침", "project_id": "p", "prompt": "정리", "interval_minutes": 60, "enabled": 1].merging(what) { $1 }
    return try JSONDecoder().decode(Schedule.self, from: JSONSerialization.data(withJSONObject: all))
  }

  @Test func whenItRuns() throws {
    #expect(try schedule(["daily_time": "09:00"]).when == "매일 09:00")
    #expect(try schedule(["daily_time": "09:00", "days": "1,2,3,4,5"]).when == "평일 09:00")
    #expect(try schedule(["daily_time": "10:30", "days": "1,4"]).when == "월, 목 10:30")
    #expect(try schedule([:]).when == "1시간마다")
    #expect(try schedule(["interval_minutes": 45]).when == "45분마다")
    #expect(try schedule(["interval_minutes": 120, "days": "6,7", "window_start": "08:00", "window_end": "22:00"]).when == "주말 08:00부터 22:00까지 2시간마다")
  }

  @Test func howItWent() throws {
    #expect(try schedule(["last_result": "failed", "last_note": "로그인"]).outcome == "실패: 로그인")
    #expect(try schedule(["last_result": "quiet"]).outcome == "새로 알릴 것이 없었습니다")
    #expect(try schedule(["last_result": "ok"]).outcome == "")
    #expect(try schedule(["enabled": 0, "conditions": "active,commits"]).only == "최근 10분 안에 맥을 썼을 때만, 지난번 뒤로 새 커밋이 있을 때만")
    #expect(try !schedule(["enabled": 0]).enabled)
  }

  /// The same words as on the Mac, to the letter.
  @Test func startingPointsAreThoseOfTheMac() throws {
    let mac = try String(contentsOf: URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../src/utils/botTemplates.ts"), encoding: .utf8)
    // The three that look at something come with the Mac that can do it.
    for one in BotTemplate.all + (mac.contains("\"leftover\"") ? BotTemplate.watching : []) {
      let timed = try #require(one.timed)
      for words in [one.name, one.role, one.values, timed.name, timed.prompt] where !words.isEmpty { #expect(mac.contains("\"" + words.replacingOccurrences(of: "\n", with: "\\n") + "\""), "\(one.id): \(words.prefix(20))") }
      #expect(mac.contains("daily_time: \"\(timed.daily_time ?? "")\""))
    }
  }

  private func draft(mode: String, missing: String = "") throws -> BotDraft {
    try JSONDecoder().decode(BotDraft.self, from: Data(#"{"draft":{"name":"이슈","role":"정리한다","project_id":"p","provider":"claude","model":"opus","effort":"low","claude_perm_mode":"\#(mode)","schedules":[{"name":"아침","prompt":"봐 줘","daily_time":null,"interval_minutes":720,"days":null,"window_start":"08:00","window_end":"22:00","conditions":null,"place":"fresh","watch":"page","watch_url":null,"watch_always":1}]},"missing":[\#(missing)]}"#.utf8))
  }
  @Test func aDraftIsNotLetFurtherThanItMay() throws {
    let plan = try #require(try draft(mode: "dontAsk").plan)
    #expect(plan.with == .init(provider: "claude", model: "opus", effort: "low", mode: .dontAsk, project: "p"))
    #expect(plan.needsAddress && plan.drafted)
    #expect(plan.timed?.when == "08:00부터 22:00까지 12시간마다")
    #expect(try draft(mode: "acceptEdits", missing: "\"project_id\"").plan?.with.project == nil)
    #expect(try draft(mode: "auto").plan == nil)
    #expect(try draft(mode: "bypassPermissions").plan == nil)
    #expect(try draft(mode: "somethingNew").plan == nil)
    #expect(try draft(mode: "plan").plan == nil)
    #expect(BotTemplate.watching[0].filled([:]) == "")
  }
  @Test func whatIsSentForOneThatLooks() throws {
    let one = BotTemplate.watching[0]
    let timing = try #require(one.timed)
    let bot = NewBot(name: "a", project_id: "p", provider: "claude", model: "opus", effort: "medium", role: one.role, values: "", claude_perm_mode: one.with.mode?.rawValue, schedules: [timing])
    let sent = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(bot)) as? [String: Any])
    #expect(sent["claude_perm_mode"] as? String == "dontAsk")
    #expect(sent["drafted"] == nil)
    let timed = try #require((sent["schedules"] as? [[String: Any]])?.first)
    #expect(timed["watch"] as? String == "sessions" && timed["place"] as? String == "fresh" && timed["interval_minutes"] as? Int == 1440 && timed["watch_url"] == nil)
  }

  @Test func aLetterIsNoPartOfTheName() throws {
    func called(_ mark: String) throws -> String { try JSONDecoder().decode(Bot.self, from: JSONSerialization.data(withJSONObject: ["id": "b", "name": "정리 봇", "mark": mark])).called }
    #expect(try called("정") == "정리 봇")
    #expect(try called("7") == "정리 봇")
    #expect(try called("") == "정리 봇")
    #expect(try called("🧹") == "🧹 정리 봇")
  }

  @Test func whatHasToBeKnown() {
    let one = BotTemplate.all[2]
    #expect(one.needed == ["맡은 서비스", "상태를 볼 곳"])
    #expect(one.filled(["맡은 서비스": "가게\n서버 ", "상태를 볼 곳": "로그"]) == "맡은 서비스 (필수): 가게 서버\n상태를 볼 곳 (필수): 로그\n코드 폴더:")
  }

  @Test func whatAProposalChanges() throws {
    let one = try JSONDecoder().decode(BotDetail.Proposal.self, from: Data(#"{"id":"p","file":"memory","before":"가\n나\n나","next":"나\n다\n\n나"}"#.utf8))
    #expect(one.changes.gone == ["가"])
    #expect(one.changes.added == ["다"])
    #expect(one.title == "기억에 적기")
    func title(_ file: String, _ next: String) throws -> String { try JSONDecoder().decode(BotDetail.Proposal.self, from: JSONSerialization.data(withJSONObject: ["id": "p", "file": file, "before": "가", "next": next])).title }
    #expect(try title("values", "나") == "내 값 바꾸기")
    #expect(try title("skill:주간 보고", "나") == "스킬 주간 보고 적기")
    #expect(try title("skill:주간 보고", "") == "스킬 주간 보고 지우기")
  }
}
