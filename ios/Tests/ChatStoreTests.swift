import Foundation
import Testing
@testable import BridgePhone

/// A Mac that answers by a script: tests decide when an answer arrives and what happens in between.
private final class FakeMac: SessionSource, @unchecked Sendable {
  private let lock = NSLock()
  private var streams: [AsyncThrowingStream<[String], Error>.Continuation] = []
  private var pending: [CheckedContinuation<SessionDetail, Error>] = []
  private(set) var reads = 0
  private(set) var sent: [(text: String, id: String)] = []
  var sendFails = false
  var holdsSend = false

  func events(of thread: String?) -> AsyncThrowingStream<[String], Error> {
    AsyncThrowingStream { c in lock.withLock { streams.append(c) }; c.yield([]) }
  }
  func session(_ id: String) async throws -> SessionDetail {
    try await withCheckedThrowingContinuation { c in lock.withLock { reads += 1; pending.append(c) } }
  }
  func older(_ id: String, before turn: String) async throws -> TurnPage { throw BridgeError.unreachable }
  func rest(of turn: String, in id: String) async throws -> TurnRest { throw BridgeError.unreachable }
  func upload(name: String, _ bytes: Data) async throws -> UploadedFile {
    lock.withLock { uploads.append(name) }
    return try JSONDecoder().decode(UploadedFile.self, from: Data(#"{"path":"/up/\#(name)"}"#.utf8))
  }
  private(set) var uploads: [String] = []
  func busyMode() async throws -> BusyMode { .steer }
  func stop(_ thread: String) async throws {}
  func goOn(_ thread: String) async throws { try note("go on") }
  func leaveCut(_ thread: String) async throws { try note("leave") }
  func act(on card: String, of thread: String, _ what: CardAct) async throws { try note("\(what.type) \(card) \(what.itemId ?? what.actionId ?? "")") }
  func rewind(_ thread: String, to turn: String) async throws -> Rewound { try note("back to \(turn)"); return Rewound(undoToken: "token", removedCount: 2) }
  func undoRewind(_ thread: String, _ token: String) async throws { try note("undo \(token)") }
  private(set) var queue: [String] = []
  var queueGone = false
  func dropQueued(_ message: String, of thread: String) async throws { try note("drop \(message)") }
  func sendQueued(_ message: String, of thread: String) async throws { try note("send \(message)") }
  private func note(_ what: String) throws { try lock.withLock { if queueGone { throw BridgeError.server(404, "") }; queue.append(what) } }
  func send(_ text: String, attachments: [String], id: String, to thread: String, mode: BusyMode) async throws -> SendResult {
    lock.withLock { sent.append((text, id)) }
    while lock.withLock({ holdsSend }) { try await Task.sleep(for: .milliseconds(5)) }
    if lock.withLock({ sendFails }) { throw BridgeError.unreachable }
    return try JSONDecoder().decode(SendResult.self, from: Data("{}".utf8))
  }

  var waiting: Int { lock.withLock { pending.count } }
  func emit(_ event: [String: Any]) {
    let json = String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self)
    _ = lock.withLock { streams.last }?.yield([json])
  }
  func cut() { lock.withLock { streams.last }?.finish(throwing: BridgeError.unreachable) }
  func answer(_ turns: [[String: Any]], asks: [[String: Any]] = [], running: Bool = true, queued: [[String: Any]] = []) {
    let body: [String: Any] = ["thread": ["id": "s", "title": "t", "running": running, "queued": queued], "turns": turns, "hasMoreTurns": false, "pendingPermissions": asks]
    let detail = try! JSONDecoder().decode(SessionDetail.self, from: JSONSerialization.data(withJSONObject: body))
    lock.withLock { pending.removeFirst() }.resume(returning: detail)
  }
  func fail() { lock.withLock { pending.removeFirst() }.resume(throwing: BridgeError.unreachable) }
}

private func turn(_ id: String, _ role: String, _ text: String = "", status: String = "done", at: String = "2026-12-24T01:00:00.000Z") -> [String: Any] {
  ["id": id, "role": role, "prompt": role == "user" ? text : "", "response": role == "user" ? "" : text, "status": status, "created_at": at]
}
private func ask(_ id: String, _ options: [[String: String]] = []) -> [String: Any] {
  ["id": id, "threadId": "s", "toolName": "Bash", "title": "Bash: ls", "command": "ls", "options": options, "createdAt": ""]
}
private func delta(_ id: String, _ text: String, _ end: Int) -> [String: Any] { ["type": "delta", "turnId": id, "text": text, "end": end] }

@MainActor private func until(_ what: Comment, _ ok: () -> Bool) async {
  for _ in 0..<600 { if ok() { return }; try? await Task.sleep(for: .milliseconds(5)) }
  Issue.record(what)
}

@MainActor private extension ChatStore {
  var plain: [String] {
    (settled + tail).compactMap { row in
      switch row.kind {
      case .block(.paragraph(let a)): String(a.characters)
      case .user(let text, _): "나: " + text
      case .outgoing(let o): "보냄: " + o.text
      default: nil
      }
    }
  }
}

// One after the other: `Stillness` is one for the whole app.
@Suite(.serialized) @MainActor struct ChatStoreTests {
  private func opened(_ turns: [[String: Any]], asks: [[String: Any]] = []) async -> (FakeMac, ChatStore) {
    let mac = FakeMac()
    let store = ChatStore("s", source: mac)
    store.open()
    await until("first read") { mac.waiting == 1 }
    mac.answer(turns, asks: asks)
    await until("ready") { store.phase == .ready }
    return (mac, store)
  }

  @Test func piecesMissedAreReadOnceNotOncePerPiece() async {
    let (mac, store) = await opened([turn("a", "primary", "가", status: "running")])
    for i in 10..<60 { mac.emit(delta("a", "x", i)); try? await Task.sleep(for: .milliseconds(1)) }
    await until("a read") { mac.waiting == 1 }
    try? await Task.sleep(for: .milliseconds(250))
    #expect(mac.waiting == 1)
    #expect(mac.reads == 2)
    let whole = "가" + String(repeating: "x", count: 58)
    mac.answer([turn("a", "primary", whole, status: "running")])
    await until("shown") { store.plain == [whole] }
    store.close()
  }

  /// Asked once for each session it has not heard of, also for the one of a report. What is copied is what is read.
  @Test func whoWroteIt() async {
    var sent = turn("a", "user", "[다른 세션 \"검토\"의 메시지. 사용자가 직접 쓴 글이 아닙니다.]\n\n고쳐 주세요."), report = turn("b", "user", "[하위 세션 보고] 안내\n\n- 세션: 서버 쪽 (threadId: abc-1)\n  상태: 완료\n  최종 응답 앞부분:\n    끝냈습니다.")
    sent["source_kind"] = "session"; sent["source_thread_id"] = "s1"
    report["source_kind"] = "child_report"; report["source_thread_id"] = "abc-1"
    let mac = FakeMac(), store = ChatStore("s", source: mac)
    var asked = 0, names: [String: String] = [:]
    store.nameOf = { names[$0] }
    store.onStranger = { asked += 1 }
    store.open()
    await until("first read") { mac.waiting == 1 }
    mac.answer([sent, report])
    await until("ready") { store.phase == .ready }
    #expect(asked == 2)
    func line() -> String? { (store.settled + store.tail).lazy.compactMap { if case .sent(let one) = $0.kind { one.line } else { nil } }.first }
    #expect(line() == "다른 세션에서 보냄")
    names = ["s1": "검토", "abc-1": "서버 쪽"]
    store.nameAnew()
    #expect(line() == "검토에서 보냄")
    #expect(asked == 2)
    #expect(store.text(ofTurn: "a") == "고쳐 주세요.")
    store.close()
  }

  /// What was removed is gone at once, and can be put back until something new is said.
  @Test func backToAnEarlierMessage() async {
    let old = [turn("u", "user", "하나"), turn("a", "primary", "답 하나"), turn("v", "user", "둘"), turn("b", "primary", "답 둘")]
    let (mac, store) = await opened(old)
    #expect(store.howMany(from: "v") == 2)
    async let went = store.rewind(to: "v")
    await until("read again") { mac.waiting == 1 }
    #expect(store.plain == ["나: 하나", "답 하나"])
    mac.answer(Array(old.prefix(2)), running: false)
    #expect(await went == nil)
    #expect(store.rewound != nil)
    async let undone = store.undoRewind()
    await until("read once more") { mac.waiting == 1 }
    mac.answer(old, running: false)
    #expect(await undone == nil)
    #expect(store.plain == ["나: 하나", "답 하나", "나: 둘", "답 둘"])
    #expect(store.rewound == nil)
    #expect(mac.queue == ["back to v", "undo token"])
    store.close()
  }

  /// A read that was on its way, and the end of the answer that was cut off, do not bring back what is gone.
  @Test func whatIsGoneStaysGone() async {
    let old = [turn("u", "user", "하나"), turn("a", "primary", "답 하나"), turn("v", "user", "둘"), turn("b", "primary", "답", status: "running")]
    let (mac, store) = await opened(old)
    mac.emit(["type": "thread_updated", "threadId": "s"])
    await until("a read before it") { mac.waiting == 1 }
    #expect(await store.rewind(to: "v") == nil)
    mac.emit(["type": "turn_done", "turn": turn("b", "primary", "답 둘")])
    mac.answer(old)
    await until("read anew") { mac.reads == 3 && mac.waiting == 1 }
    #expect(store.plain == ["나: 하나", "답 하나"])
    mac.answer(Array(old.prefix(2)), running: false)
    await until("settled") { !store.running }
    #expect(store.plain == ["나: 하나", "답 하나"])
    store.close()
  }

  @Test func twoAnswersAtOnceKeepTheirText() async {
    let (mac, store) = await opened([turn("a", "primary", "하나", status: "running")])
    mac.emit(["type": "turn_start", "turn": turn("u", "user", "잠깐", at: "2026-12-24T01:00:01.000Z")])
    mac.emit(["type": "turn_start", "turn": turn("b", "primary", "", status: "running", at: "2026-12-24T01:00:02.000Z")])
    mac.emit(delta("a", "둘", 3))
    mac.emit(delta("b", "셋", 1))
    await until("both") { store.plain == ["하나둘", "나: 잠깐", "셋"] }
    mac.emit(delta("a", "넷", 4))
    mac.emit(delta("b", "다섯", 3))
    await until("both go on") { store.plain == ["하나둘넷", "나: 잠깐", "셋다섯"] }
    #expect(mac.reads == 1)
    store.close()
  }

  @Test func aTurnThatBeginsDuringTheFirstReadStays() async {
    let mac = FakeMac()
    let store = ChatStore("s", source: mac)
    store.open()
    await until("first read") { mac.waiting == 1 }
    mac.emit(["type": "turn_start", "turn": turn("b", "primary", "", status: "running")])
    mac.emit(delta("b", "새 글", 3))
    try? await Task.sleep(for: .milliseconds(30))
    // Made in the same millisecond as the last turn of the snapshot.
    mac.answer([turn("u", "user", "질문")])
    await until("both") { store.plain == ["나: 질문", "새 글"] }
    store.close()
  }

  /// The snapshot is older than the run that began while it was on its way.
  @Test func aRunThatBeginsDuringAReadCanBeStopped() async {
    let mac = FakeMac()
    let store = ChatStore("s", source: mac)
    store.open()
    await until("first read") { mac.waiting == 1 }
    mac.emit(["type": "run_state", "running": true])
    await until("running") { store.running }
    mac.answer([turn("u", "user", "질문")], running: false)
    await until("ready") { store.phase == .ready }
    #expect(store.running)
    store.close()
  }

  @Test func whatHadComeBeforeThePageWasLeftIsLetOut() async {
    let (mac, store) = await opened([turn("a", "primary", "", status: "running")])
    let long = String(repeating: "가나다라마바사아자차", count: 80)
    mac.emit(delta("a", long, long.utf16.count))
    await until("a part of it") { !(store.plain.first ?? "").isEmpty }
    #expect(store.plain != [long])
    store.close()
    store.open()
    await until("second read") { mac.waiting == 1 }
    mac.answer([turn("a", "primary", long, status: "running")])
    await until("all of it") { store.plain == [long] }
    store.close()
  }

  @Test func aFileGoesUpUnderItsName() async {
    let (mac, store) = await opened([])
    store.send("", pictures: [Enclosed(data: Data([1]), name: "보고서.pdf"), Enclosed(data: Data([2]))])
    await until("sent") { mac.sent.count == 1 }
    #expect(mac.uploads == ["보고서.pdf", "photo-2.jpg"])
    #expect(mac.sent[0].text == "이 사진을 봐 주세요.")
    #expect(FileKind.sends("a.HWP") && !FileKind.sends("a.sh") && !FileKind.sends("Makefile"))
    store.close()
  }

  @Test func workThatWasCutOff() async {
    let (mac, store) = await opened([turn("u", "user", "질문")])
    #expect(store.cutOff == nil)
    mac.emit(["type": "interruption", "threadId": "s", "interruption": ["turn_id": "a", "reason": "exit", "state": "offered", "why": "tool", "tool": "Bash: ls", "due_at": 0]])
    await until("told") { store.cutOff?.why == "tool" }
    async let gone = store.settleCut(goOn: true)
    await until("read again") { mac.waiting == 1 }
    // The run before it is still ending: the Mac says that it waits, and the line stays.
    mac.emit(["type": "interruption", "threadId": "s", "interruption": ["turn_id": "a", "reason": "network", "state": "waiting", "why": "", "tool": "", "due_at": 0]])
    await until("waits") { store.cutOff?.waits == true }
    mac.answer([turn("u", "user", "질문")])
    #expect(await gone == nil)
    #expect(mac.queue == ["go on"])
    #expect(store.cutOff?.waits == true)
    mac.emit(["type": "interruption", "threadId": "s", "interruption": NSNull()])
    await until("over") { store.cutOff == nil }
    store.close()
  }

  @Test func aMessageThatWaitsIsSentOrDropped() async {
    let mac = FakeMac()
    let store = ChatStore("s", source: mac)
    store.open()
    await until("first read") { mac.waiting == 1 }
    mac.answer([turn("u", "user", "질문")], queued: [["id": "q1", "prompt": "하나"], ["id": "q2", "prompt": "둘"]])
    let waits = { store.tail.compactMap { if case .queued(let q, _) = $0.kind { q.id } else { nil } } }
    await until("both wait") { waits() == ["q1", "q2"] }
    async let sent = store.settleQueued("q1", send: true)
    await until("gone at once") { waits() == ["q2"] }
    await until("read again") { mac.waiting == 1 }
    mac.answer([turn("u", "user", "질문")], queued: [["id": "q2", "prompt": "둘"]])
    #expect(await sent == nil)
    #expect(mac.queue == ["send q1"])
    // It went out while the finger was on its way.
    mac.queueGone = true
    async let late = store.settleQueued("q2", send: false)
    await until("read once more") { mac.waiting == 1 }
    mac.answer([turn("u", "user", "질문"), turn("u2", "user", "둘")])
    #expect(await late == "이 메시지는 이미 전달됐거나 맥에서 취소됐습니다.")
    #expect(waits().isEmpty)
    store.close()
  }

  @Test func answeredElsewhereIsOver() async throws {
    let (_, store) = await opened([turn("u", "user", "질문")], asks: [ask("one"), ask("two")])
    store.over(try #require(store.asks.first))
    #expect(store.asks.map(\.id) == ["two"])
    store.close()
  }

  /// Nothing of an answer is brought onto the screen while the page moves, and nothing of it is lost.
  @Test func whatComesWhileThePageMovesWaits() async {
    let (mac, store) = await opened([turn("a", "primary", "하나", status: "running")])
    Stillness.begin()
    mac.emit(delta("a", "둘", 3))
    mac.emit(["type": "turn_done", "turn": turn("a", "primary", "하나둘 끝")])
    try? await Task.sleep(for: .milliseconds(200))
    #expect(store.plain == ["하나"])
    Stillness.end()
    await until("all") { store.plain == ["하나둘 끝"] }
    store.close()
  }

  @Test func aFingerThatRestsDoesNotHoldTheNewsBack() async {
    Stillness.begin()
    let began = Date.now
    await Stillness.rest()
    Stillness.end()
    #expect(abs(-began.timeIntervalSinceNow - Stillness.most) < 0.4)
  }

  @Test func asksThatComeOrEndDuringARead() async {
    let (mac, store) = await opened([turn("u", "user", "질문")], asks: [ask("old")])
    #expect(store.asks.map(\.id) == ["old"])
    mac.emit(["type": "thread_updated"])
    await until("second read") { mac.waiting == 1 }
    mac.emit(["type": "permission_resolved", "requestId": "old"])
    mac.emit(["type": "permission_request", "request": ask("new")])
    await until("over the stream") { store.asks.map(\.id) == ["new"] }
    mac.answer([turn("u", "user", "질문")], asks: [ask("old")])
    try? await Task.sleep(for: .milliseconds(50))
    #expect(store.asks.map(\.id) == ["new"])
    store.close()
  }

  @Test func aLostAnswerIsAskedForAgain() async {
    let (mac, store) = await opened([turn("u", "user", "질문")])
    mac.cut()
    await until("joined again") { mac.waiting == 1 }
    mac.fail()
    await until("another try") { mac.waiting == 1 }
    mac.answer([turn("u", "user", "질문"), turn("a", "primary", "그사이 온 답")])
    await until("nothing missing") { store.plain == ["나: 질문", "그사이 온 답"] }
    store.close()
  }

  @Test func theSameWordsTwiceAreTwoMessages() async {
    let (mac, store) = await opened([turn("u", "user", "계속해")])
    mac.sendFails = true
    mac.holdsSend = true
    store.send("계속해", pictures: [])
    mac.emit(["type": "run_state", "running": true])
    mac.emit(["type": "turn_start", "turn": turn("a", "primary", "답", status: "running")])
    try? await Task.sleep(for: .milliseconds(40))
    #expect(store.plain.filter { $0 == "보냄: 계속해" }.count == 1)
    mac.holdsSend = false
    await until("says that it failed") { store.tail.contains { if case .outgoing(let o) = $0.kind, case .failed = o.state { true } else { false } } }
    store.close()
  }

  @Test func aSentMessageStaysUntilTheMacShowsIt() async {
    let (mac, store) = await opened([turn("u", "user", "질문")])
    mac.emit(["type": "thread_updated"])
    await until("a read from before") { mac.waiting == 1 }
    store.send("새 말", pictures: [])
    await until("sent") { mac.sent.count == 1 }
    try? await Task.sleep(for: .milliseconds(30))
    mac.answer([turn("u", "user", "질문")])
    await until("the next read") { mac.waiting == 1 }
    #expect(store.plain == ["나: 질문", "보냄: 새 말"])
    mac.answer([turn("u", "user", "질문"), turn("v", "user", "새 말")])
    await until("once") { store.plain == ["나: 질문", "나: 새 말"] }
    store.close()
  }

  private func steps(_ chat: ChatStore) -> [String] { (chat.settled + chat.tail).compactMap { if case .step(let t) = $0.kind { t.id } else { nil } } }

  @Test func toolsOfARunningTurnOutliveAReadAndItsEnd() async {
    let (mac, chat) = await opened([turn("u", "user", "해 줘"), turn("a", "primary", "", status: "running")])
    func tool(_ id: String) -> [String: Any] { ["type": "tool", "turnId": "a", "tool": ["id": id, "name": "Bash", "summary": "Bash: \(id)", "status": "done"]] }
    mac.emit(tool("one"))
    chat.unfold("a")
    await until("first tool") { steps(chat) == ["one"] }
    mac.emit(["type": "threads_changed"])
    mac.emit(["type": "thread_updated"])
    Task { await chat.read() }
    await until("a read") { mac.waiting > 0 }
    mac.emit(tool("two"))
    await until("second tool") { steps(chat) == ["one", "two"] }
    // Made on the Mac before the second.
    var old = turn("a", "primary", "", status: "running")
    old["tool_events_json"] = #"[{"id":"one","name":"Bash","summary":"Bash: one","status":"done"}]"#
    mac.answer([turn("u", "user", "해 줘"), old])
    try? await Task.sleep(for: .milliseconds(150))
    #expect(steps(chat) == ["one", "two"])
    var done = turn("a", "primary", "끝")
    done["tool_count"] = 2
    mac.emit(["type": "turn_done", "turn": done])
    await until("the end") { chat.plain.contains("끝") }
    #expect(steps(chat) == ["one", "two"], "what was open stays open")
  }

  @Test func aFailedMessageIsNotTakenForAnother() async {
    let (mac, chat) = await opened([])
    mac.sendFails = true
    chat.send("같은 말", pictures: [])
    await until("failed") { chat.tail.contains { if case .outgoing(let o) = $0.kind { o.state != .sending } else { false } } }
    let failed = chat.tail.compactMap { if case .outgoing(let o) = $0.kind { o.id } else { nil } }[0]
    mac.sendFails = false
    mac.holdsSend = true
    chat.send("같은 말", pictures: [])
    chat.retry("nobody")
    mac.emit(["type": "turn_start", "turn": turn("u2", "user", "같은 말")])
    await until("confirmed") { chat.plain.contains("나: 같은 말") }
    #expect(chat.tail.compactMap { if case .outgoing(let o) = $0.kind { o.id } else { nil } } == [failed], "the one that did not go out is still there")
    mac.holdsSend = false
  }

  @Test func onceNeverMeansMore() throws {
    func made(_ kinds: [String]) throws -> Ask {
      try JSONDecoder().decode(Ask.self, from: JSONSerialization.data(withJSONObject: ask("a", kinds.map { ["optionId": $0, "label": $0, "kind": $0] })))
    }
    let agy = try made(["allow_turn", "allow_always", "allow_once_secondary", "reject_once"])
    #expect(agy.once?.kind == "allow_once_secondary")
    #expect(agy.further.map(\.kind) == ["allow_turn", "allow_always"])
    #expect(try made(["allow_turn", "reject_once"]).once == nil)
  }
}
