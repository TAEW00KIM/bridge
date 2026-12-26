import XCTest
@testable import BridgePhone

final class FolderTests: XCTestCase {
  private func project(_ id: String, _ group: String?) -> Project { Project(id: id, name: "폴더 \(id)", cwd: nil, group: group) }

  private func item(_ id: String, in project: String, under parent: String? = nil, bot: String? = nil, of: Project? = nil) throws -> BoardItem {
    var thread: [String: Any] = ["id": id, "project_id": project, "title": "세션 \(id)", "updated_at": "2026-12-24T00:00:00.000Z"]
    thread["parent_thread_id"] = parent
    thread["bot_id"] = bot
    var all: [String: Any] = ["thread": thread, "pendingPermissions": []]
    if let of { all["project"] = ["id": of.id, "name": of.name, "group_name": of.group as Any] }
    return try JSONDecoder().decode(BoardItem.self, from: JSONSerialization.data(withJSONObject: all))
  }

  private func drawn(_ groups: [FolderGroup]) -> [String] {
    groups.flatMap { g in ["[\(g.name)]"] + g.folders.flatMap { f in [f.project.id] + f.rows.map { String(repeating: "-", count: $0.depth + 1) + $0.item.id } } }
  }

  func testGroupsAndOrderAreThoseOfTheMac() throws {
    let projects = [project("c", "생활"), project("a", "개발"), project("m", "Main"), project("b", nil), project("e", "학교")]
    let items = try [item("2", in: "a"), item("1", in: "a"), item("3", in: "b"), item("4", in: "m")]
    XCTAssertEqual(drawn(Folders.groups(projects, items)), ["[Main]", "m", "-4", "[개발]", "a", "-2", "-1", "b", "-3", "[학교]", "e", "[생활]", "c"], "the order that came is kept, a folder without a session is there")
    XCTAssertFalse(Folders.groups(projects, items)[0].hasHead)
  }

  func testChildrenStandBelowTheirSession() throws {
    let items = try [item("kid", in: "a", under: "top"), item("top", in: "a"), item("grandkid", in: "a", under: "kid"), item("far", in: "b", under: "top"), item("orphan", in: "a", under: "gone")]
    let groups = Folders.groups([project("a", "개발"), project("b", "개발")], items)
    XCTAssertEqual(drawn(groups), ["[개발]", "a", "-top", "--kid", "---grandkid", "-orphan", "b", "-far"])
    XCTAssertEqual(groups[0].folders[1].rows[0].from, "세션 top")
    XCTAssertNil(groups[0].folders[0].rows.last?.from)
  }

  func testNoSessionIsLostInACircle() throws {
    let items = try [item("x", in: "a", under: "y"), item("y", in: "a", under: "x"), item("self", in: "a", under: "self")]
    XCTAssertEqual(drawn(Folders.groups([project("a", nil)], items)), ["[개발]", "a", "-self", "-x", "--y"])
  }

  func testBotsStandElsewhere() throws {
    XCTAssertEqual(drawn(Folders.groups([project("a", nil)], try [item("1", in: "a", bot: "b1"), item("2", in: "a")])), ["[개발]", "a", "-2"])
  }

  func testFinding() throws {
    let items = try [item("1", in: "a"), item("2", in: "a"), item("3", in: "b")]
    let projects = [project("a", nil), project("b", "생활"), project("c", "생활")]
    XCTAssertEqual(drawn(Folders.groups(projects, items, finding: "세션 2")), ["[개발]", "a", "-2"])
    XCTAssertEqual(drawn(Folders.groups(projects, items, finding: "폴더 b")), ["[생활]", "b", "-3"])
    XCTAssertEqual(drawn(Folders.groups(projects, items, finding: "없는 말")), [])
  }

  /// The list of the folders did not come: the sessions are there all the same.
  func testWithoutTheListOfFolders() throws {
    let a = project("a", "회사")
    XCTAssertEqual(drawn(Folders.groups([], try [item("1", in: "a", of: a), item("2", in: "a", of: a)])), ["[회사]", "a", "-1", "-2"])
  }

  func testANewSessionIsTheUsualOneOfTheMac() throws {
    let all = try JSONDecoder().decode(Providers.self, from: Data(#"{"providers":[{"id":"claude","models":[{"id":"opus","label":"Opus"}]},{"id":"agy","defaultModel":"neon","models":[{"id":"x","label":"X"}]}],"defaultProvider":"claude"}"#.utf8))
    XCTAssertEqual(all.usual(in: "p"), NewSession(project_id: "p", primary_provider: "claude", primary_model: "opus", primary_effort: "medium"))
    XCTAssertEqual(Providers(providers: all.providers, defaultProvider: "agy").usual(in: "p").primary_model, "neon")
    XCTAssertEqual(Providers(providers: all.providers, defaultProvider: "agy").usual(in: "p").primary_effort, "high")
    XCTAssertEqual(Providers(providers: [], defaultProvider: nil).usual(in: "p"), NewSession(project_id: "p"), "then the Mac chooses")
  }

  private var settings: MacSettings {
    get throws { try JSONDecoder().decode(MacSettings.self, from: Data(#"{"general":{"defaultProvider":"auto","busySendMode":"steer"},"models":{"claude":"sonnet","agy":"auto","codex":"gone","verifierEffort":"high"},"notify":{"events":{"done":true},"doneMinSeconds":45}}"#.utf8)) }
  }

  /// The list of the CLIs tells what the Mac takes by itself: what the user has set goes before it.
  func testTheUsualModelIsTheOneThatIsSet() throws {
    let all = try JSONDecoder().decode(Providers.self, from: Data(#"{"providers":[{"id":"claude","models":[{"id":"opus","label":"Opus"},{"id":"sonnet","label":"Sonnet"}]},{"id":"agy","defaultModel":"neon","models":[{"id":"x","label":"X"},{"id":"neon","label":"Neon"}]},{"id":"codex","defaultModel":"sol","models":[{"id":"sol","label":"Sol"}]}],"defaultProvider":"claude"}"#.utf8)).set(as: settings)
    XCTAssertEqual(all.usual(in: "p").primary_model, "sonnet")
    XCTAssertEqual(all.providers.map { $0.usualModel?.label }, ["Sonnet", "Neon", "gone"], "also one that is no longer in the list")
    XCTAssertEqual(all.providers.map { $0.newestModel?.label }, [nil, "Neon", "Sol"])
  }

  func testOnlyWhatIsSetGoesToTheMac() throws {
    func sent(_ what: MacSettings.Change) throws -> NSDictionary { try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(what)) as? NSDictionary) }
    XCTAssertEqual(try sent(.busy(.queue)), ["general": ["busySendMode": "queue"]])
    XCTAssertEqual(try sent(.model("auto", of: "agy")), ["general": ["defaultProvider": "agy"], "models": ["agy": "auto"]])
    XCTAssertEqual(try sent(.event("done", false)), ["notify": ["events": ["done": false]]])
    XCTAssertEqual(try sent(.doneAfter(300)), ["notify": ["doneMinSeconds": 300]])
    let now = try settings
    XCTAssertTrue(now.has(.doneAfter(45)))
    XCTAssertFalse(now.has(.model("sonnet", of: "claude")), "the CLI is not the one that is set")
    XCTAssertTrue(now.with(.model("sonnet", of: "claude")).has(.model("sonnet", of: "claude")))
  }
}
