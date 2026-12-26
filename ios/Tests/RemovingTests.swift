import Foundation
import Testing
@testable import BridgePhone

/// What cannot be undone says what is lost, and what lets an agent go further is told apart from what holds it back.
@MainActor struct RemovingTests {
  private func session(_ id: String, archived: Bool = false, worktree: String? = nil, perm: String? = nil) throws -> SessionInfo {
    var raw: [String: Any] = ["id": id, "title": id, "archived": archived ? 1 : 0]
    raw["worktree_path"] = worktree
    raw["claude_perm_mode"] = perm
    return try JSONDecoder().decode(SessionInfo.self, from: JSONSerialization.data(withJSONObject: raw))
  }

  @Test func aFolderSaysWhatGoesWithIt() throws {
    #expect(DrawerView.loss([]) == "세션이 없는 폴더입니다. 맥에 있는 폴더와 파일은 그대로 남습니다.")
    #expect(DrawerView.loss([try session("a"), try session("b", archived: true)]) == "이 폴더의 세션 2개(보관한 1개 포함)와 대화 기록이 모두 지워지며 되돌릴 수 없습니다. 맥에 있는 폴더와 파일은 그대로 남습니다.")
    #expect(DrawerView.loss([], schedules: 2) == "세션이 없는 폴더입니다. 예약 2개도 지워집니다. 맥에 있는 폴더와 파일은 그대로 남습니다.")
    #expect(DrawerView.loss([try session("a", worktree: "/w")]).contains("워크트리 1개도 지워지고, 합치지 않은 변경은 사라집니다."))
  }

  @Test func whatGoesFurther() throws {
    #expect(try session("a", perm: "acceptEdits").permMode == .acceptEdits)
    #expect(try session("a", perm: "somethingNew").permMode == nil)
    #expect(PermMode.auto.goesFurther(than: .acceptEdits))
    #expect(PermMode.bypassPermissions.goesFurther(than: .auto))
    #expect(PermMode.dontAsk.goesFurther(than: .plan))
    #expect(!PermMode.plan.goesFurther(than: .auto))
    #expect(!PermMode.auto.goesFurther(than: .auto))
    // Of a mode this app does not know nothing can be said: then it is always asked.
    for mode in PermMode.allCases { #expect(mode.goesFurther(than: nil)) }
  }

  /// No way around the look at the phone, before anything is sent.
  @Test func widerOnlyWithTheProof() async throws {
    let client = BridgeClient(BridgeAddress("http://127.0.0.1:9")!)
    await #expect(throws: BridgeError.refused("권한 방식은 본인 확인을 거쳐야 바꿀 수 있습니다.")) { try await client.change("a", ["claude_perm_mode": "bypassPermissions"]) }
    let now = try session("a", perm: "acceptEdits")
    await #expect(throws: BridgeError.refused("권한 방식은 본인 확인을 거쳐야 넓힐 수 있습니다.")) { try await client.narrow(now, to: .auto) }
    await #expect(throws: BridgeError.refused("권한 방식은 본인 확인을 거쳐야 넓힐 수 있습니다.")) { try await client.narrow(bot: "b", from: .plan, to: .auto) }
  }

  @Test func aSkillStandsBeforeTheMessage() {
    let all = [Skill(name: "정리", description: "", providers: ["claude"], path: "/p/a"), Skill(name: "정리", description: "", providers: ["claude", "agy"], path: "/h/a"), Skill(name: "그림", description: "", providers: ["agy"], path: "/h/b")]
    #expect(Skill.known(all, to: "claude").map(\.path) == ["/p/a"])
    #expect(Skill.known(all, to: "agy").map(\.path) == ["/h/a", "/h/b"])
    #expect(Skill.put("정리", before: "") == "/정리 ")
    #expect(Skill.put("정리", before: "오늘 한 일") == "/정리 오늘 한 일")
    #expect(Skill.put("정리", before: "/그림 오늘 한 일") == "/정리 오늘 한 일")
    // A path is not a command.
    #expect(Skill.put("정리", before: "/Users/a 를 봐 줘") == "/정리 /Users/a 를 봐 줘")
  }

  @Test func whatItDidWithAnother() throws {
    func link(_ raw: [String: Any]) throws -> SessionLink { try JSONDecoder().decode(SessionLink.self, from: JSONSerialization.data(withJSONObject: ["id": "l", "turn_id": "t", "target_thread_id": "x", "target_title": "검토", "queued": 0].merging(raw) { $1 })) }
    #expect(try link(["action": "spawn"]).said(nil) == "새 세션 검토 띄움")
    #expect(try link(["action": "close"]).said("새 이름") == "새 이름 닫음")
    #expect(try link(["action": "send"]).said(nil) == "검토에 보냄")
    #expect(try link(["action": "send", "queued": 1, "position": 2]).said(nil) == "검토에 보냄, 대기 2번으로 들어감")
    #expect(try link(["action": "send", "queued": 1, "position": 2, "delivered_at": "2026-12-24"]).said(nil) == "검토에 보냄, 전달됨")
    #expect(try link(["action": "send", "target_title": ""]).said(nil) == "삭제된 세션에 보냄")
  }
}
