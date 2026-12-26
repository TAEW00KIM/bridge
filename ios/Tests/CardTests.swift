import Foundation
import Testing
@testable import BridgePhone

struct CardTests {
  private func card(_ nodes: String, state: String = "{}", fallback: String = "") throws -> Card {
    try JSONDecoder().decode(Card.self, from: JSONSerialization.data(withJSONObject: ["surface_id": "c", "turn_id": "t", "title": "", "status": "active", "fallback_text": fallback, "nodes_json": nodes, "state_json": state]))
  }

  @Test func partsOfTheMac() throws {
    let one = try card(#"[{"type":"kv","items":[{"key":"가지","value":"main","tone":"ok"}]},{"type":"table","columns":["가","나"],"rows":[["1"],["2","3","4"]]},{"type":"checklist","items":[{"id":"a","label":"하나","checked":true},{"id":"b","label":"둘"}]},{"type":"section","title":"더","collapsed":true,"children":[{"type":"text","text":"안"},{"type":"나중에 생긴 것"}]},{"type":"actions","items":[{"id":"go","label":"진행","style":"primary","payload":{"n":1}}]}]"#, state: #"{"checked":{"a":false},"lastAction":{"actionId":"go","label":"진행","at":""}}"#)
    #expect(one.title == "c")
    #expect(one.parts.count == 5)
    guard case .table(let table, _) = one.parts[1], case .checks(let checks) = one.parts[2], case .section(let title, let shut, let inside) = one.parts[3] else { Issue.record("parts"); return }
    // As wide as its head, whatever a line has.
    #expect(table.rows.map { $0.map { String($0.characters) } } == [["1", ""], ["2", "3"]])
    #expect(checks.map(one.isOn) == [false, false])
    #expect(title == "더" && shut)
    // What this app does not know is left out, and the rest stays.
    #expect(inside == [.text("안", tone: nil)])
    #expect(one.chosen == "go")
  }

  @Test func withoutPartsItsWords() throws {
    #expect(try card("[]", fallback: "글만 있음").parts == [.text("글만 있음", tone: nil)])
    #expect(try card("망가진 글", state: "망가진 글").parts.isEmpty)
  }
}
