import Foundation
import Testing
@testable import BridgePhone

struct LiveTests {
  /// As the server sends it: plain numbers, by these names.
  @Test func whatTheServerSends() throws {
    func state(_ json: String) throws -> BridgeWork.ContentState { try JSONDecoder().decode(BridgeWork.ContentState.self, from: Data(json.utf8)) }
    let one = try state(#"{"running": 2, "waiting": 1, "since": 1766588100}"#)
    #expect(one.start == Date(timeIntervalSince1970: 1766588100))
    #expect(one.said == "1개가 내 답을 기다림, 2개 도는 중")
    #expect(try state(#"{"running": 0, "waiting": 1}"#).said == "1개가 내 답을 기다림")
    #expect(try state(#"{"running": 3, "waiting": 0, "since": null}"#).said == "3개 도는 중")
    #expect(try state(#"{"running": 0, "waiting": 0}"#).isOver)
  }

  /// Only numbers can be in it: whatever is added here is seen by whoever holds the phone.
  @Test func nothingButNumbers() throws {
    let kept = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(BridgeWork.ContentState(running: 1, waiting: 1, since: 1))) as? [String: Any])
    #expect(Set(kept.keys) == ["running", "waiting", "since"])
    #expect(kept.values.allSatisfy { $0 is NSNumber })
  }
}
