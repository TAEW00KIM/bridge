import Foundation
import Testing
@testable import BridgePhone

struct CutTests {
  private func cut(_ reason: String, _ state: String, _ why: String = "", _ tool: String = "", due: Double = 0) throws -> Cut {
    try JSONDecoder().decode(Cut.self, from: JSONSerialization.data(withJSONObject: ["turn_id": "t", "reason": reason, "state": state, "why": why, "tool": tool, "due_at": due]))
  }

  @Test func said() throws {
    let now = Date.now
    #expect(try cut("network", "waiting", due: (now.timeIntervalSince1970 + 5) * 1000).said(now: now) == "연결이 끊겨 작업이 멈췄습니다. 곧 저절로 이어 갑니다.")
    #expect(try cut("restart", "waiting").said() == "앱이 다시 시작되어 작업이 멈췄습니다. 앞의 실행이 아직 끝나지 않아, 끝나는 대로 이어 갑니다.")
    #expect(try cut("exit", "offered", "tool", "Bash: git push").said() == "실행하던 프로그램이 꺼져 작업이 멈췄습니다. 이 작업을 하던 중이라 끝났는지 알 수 없습니다: Bash: git push")
    #expect(try cut("exit", "offered", "tool").said().hasSuffix("앞의 실행이 아직 남아 있는지 알 수 없습니다."))
    #expect(try cut("limit", "offered", "limit").said().hasSuffix("한도가 언제 풀리는지 알 수 없습니다."))
    #expect(try cut("restart", "offered", "off").said() == "앱이 다시 시작되어 작업이 멈췄습니다.")
  }

  @Test func whatTheButtonSays() throws {
    #expect(try cut("network", "waiting").action == "지금 잇기")
    #expect(try cut("exit", "offered", "tool").action == "확인하고 잇기")
    #expect(try cut("restart", "offered", "old").action == "이어 하기")
  }
}
