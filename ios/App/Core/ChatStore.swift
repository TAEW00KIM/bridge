import Foundation
import Observation

/// One open session: what is loaded, what arrives, what is on its way out.
@MainActor @Observable
final class ChatStore {
  enum Phase: Equatable { case loading, ready, failed(String) }

  let sessionID: String
  private(set) var info: SessionInfo?
  /// Turns that are over, and what still moves below them. Apart, so that a list of thousands of rows is not gone
  /// through for every piece of an answer.
  private(set) var settled: [ChatRow] = []
  private(set) var tail: [ChatRow] = []
  private(set) var revision = 0
  private(set) var phase: Phase = .loading
  private(set) var running = false
  /// A message is on its way: the answer to it can be stopped as well.
  private(set) var sending = false
  /// What the Mac does with a message that comes while the session works.
  private(set) var busyMode: BusyMode?
  func now(_ mode: BusyMode) { if busyMode != mode { busyMode = mode } }
  private(set) var asks: [Ask] = []
  /// Work that was cut off and lies there.
  private(set) var cutOff: Cut?
  private(set) var hasOlder = false
  private(set) var loadingOlder = false
  /// The stream stands. Without it the screen may be behind.
  private(set) var connected = false
  private(set) var lastAnswerAt: Date?
  var onUnregistered: () -> Void = {}
  /// For measuring.
  var onRead: () -> Void = {}

  @ObservationIgnored private let source: any SessionSource
  @ObservationIgnored private var turns: [Turn] = []
  @ObservationIgnored private var cut = 0
  @ObservationIgnored private var lastDay: Date?
  @ObservationIgnored private var settledDay: Date?
  @ObservationIgnored private var built: [String: [ChatRow]] = [:]
  @ObservationIgnored private var outgoing: [Outgoing] = []
  /// Taken by the Mac. They stay on the screen until the answer that has them as a turn or in the queue.
  @ObservationIgnored private var delivered: Set<String> = []
  @ObservationIgnored private var queued: [QueuedMessage] = []
  /// Answers that are being written. Two at once when a message went into a running turn.
  @ObservationIgnored private var live: [String: (text: StreamedText, markdown: GrowingMarkdown)] = [:]
  @ObservationIgnored private var flush: Task<Void, Never>?
  @ObservationIgnored private var reload: Task<Void, Never>?
  @ObservationIgnored private var link: Task<Void, Never>?
  /// The read that runs. One that hangs on a connection that is gone would keep every later one waiting.
  @ObservationIgnored private var current: Task<Void, Never>?
  @ObservationIgnored private var reading = false
  @ObservationIgnored private var readAgain = false
  /// What came over the stream since the running read began: its answer may be older than that.
  @ObservationIgnored private var sinceRead = SinceRead()
  @ObservationIgnored private var readFailures = 0

  private struct SinceRead {
    var turns: Set<String> = []
    var asked: Set<String> = []
    var settled: Set<String> = []
    var tools: [(turn: String, tool: ToolEvent)] = []
    /// Messages the Mac had taken before the read began: only those must be in its answer.
    var delivered: Set<String> = []
    var running: Bool?
    /// What came over the stream is newer, also when it says that there is nothing any more.
    var cut: Cut??
    /// Waiting messages that were sent or dropped here.
    var unqueued: Set<String> = []
  }

  init(_ sessionID: String, source: any SessionSource) {
    self.sessionID = sessionID
    self.source = source
  }

  var isEmpty: Bool { phase == .ready && settled.isEmpty && tail.isEmpty }

  // MARK: Connection

  /// Joins the stream and reads the session. Called again when the app comes back.
  func open() {
    link?.cancel()
    link = Task { [weak self] in
      var wait = 0.5
      while !Task.isCancelled {
        guard let self else { return }
        do {
          for try await events in source.events(of: sessionID) {
            if events.isEmpty {
              // First the stream, then the snapshot: what happens in between comes twice and is told apart, never not at all.
              connected = true
              wait = 0.5
              Task { if let mode = try? await source.busyMode(), mode != busyMode { busyMode = mode } }
              scheduleReload(after: 0)
            }
            if !events.isEmpty { await Stillness.rest() }
            // Left while it waited: nothing may begin anew on a page that is closed.
            if Task.isCancelled { return }
            for e in events { if let event = SessionEvent.decode(e) { take(event) } }
          }
        } catch BridgeError.unregistered {
          connected = false
          return onUnregistered()
        } catch {}
        if Task.isCancelled { return }
        connected = false
        if turns.isEmpty, phase == .loading { phase = .failed(BridgeError.unreachable.text) }
        try? await Task.sleep(for: .seconds(wait))
        wait = min(wait * 2, 15)
      }
    }
  }

  func close() {
    link?.cancel()
    link = nil
    reload?.cancel()
    reload = nil
    current?.cancel()
    current = nil
    readAgain = false
    late?.cancel()
    flush?.cancel()
    flush = nil
    connected = false
  }

  private func scheduleReload(after seconds: Double = 0.3) {
    // One that waits is enough: pieces of an unknown turn would put it off for as long as they come.
    if reload != nil, seconds > 0 { return }
    reload?.cancel()
    reload = Task { [weak self] in
      if seconds > 0 { try? await Task.sleep(for: .seconds(seconds)) }
      guard let self, !Task.isCancelled else { return }
      // From here on it is not put off any more, but it ends with the page.
      if !reading { current = reload }
      reload = nil
      await read()
    }
  }

  /// Newest page, laid over what is there. Older pages stay when the two still meet. One read at a time: a call during
  /// a read leads to one more after it. False when the Mac did not answer.
  @discardableResult
  func read() async -> Bool {
    if reading { readAgain = true; return false }
    reading = true
    sinceRead = SinceRead(delivered: delivered)
    let began = era
    defer {
      reading = false
      if readAgain { readAgain = false; scheduleReload(after: 0.1) }
    }
    do {
      let detail = try await source.session(sessionID)
      let parsed = await Self.build(detail.turns.filter { !$0.running && !isKnown($0) })
      // A conversation that is not there yet is not held back.
      if phase == .ready { await Stillness.rest() }
      try Task.checkCancellation()
      // Read before the conversation was taken back, or put back: it tells of what is no longer so.
      guard began == era else { readAgain = true; return false }
      apply(detail, parsed)
      readFailures = 0
      return true
    } catch is CancellationError {
      return false
    } catch BridgeError.unregistered {
      onUnregistered()
      return false
    } catch {
      if turns.isEmpty { phase = .failed((error as? BridgeError)?.text ?? BridgeError.unreachable.text) }
      // The stream may stand while this one request was lost: without another try the gap would stay unseen.
      if link != nil {
        readFailures += 1
        scheduleReload(after: min(pow(2, Double(readFailures)) / 2, 15))
      }
      return false
    }
  }

  private func isKnown(_ turn: Turn) -> Bool { built[turn.id] != nil && turns.contains { $0 == turn } }

  @concurrent private static func build(_ turns: [Turn]) async -> [String: [ChatRow]] {
    var out: [String: [ChatRow]] = [:]
    for t in turns { out[t.id] = ChatRows.rows(of: t) }
    return out
  }

  private func apply(_ detail: SessionDetail, _ parsed: [String: [ChatRow]]) {
    info = detail.thread
    running = sinceRead.running ?? detail.thread.running
    let lies = sinceRead.cut ?? detail.interruption
    if cutOff != lies { cutOff = lies }
    let news = asks.filter { sinceRead.asked.contains($0.id) }
    let fresh = detail.pendingPermissions.filter { !sinceRead.settled.contains($0.id) }
    asks = fresh + news.filter { n in !fresh.contains { $0.id == n.id } }
    queued = detail.thread.queued.filter { !sinceRead.unqueued.contains($0.id) }
    built.merge(parsed) { $1 }
    cards = detail.surfaces ?? []
    links = Dictionary(grouping: detail.links ?? []) { $0.turn ?? "" }
    let known = Set(detail.turns.map(\.id))
    let newer = turns.filter { sinceRead.turns.contains($0.id) && !known.contains($0.id) }
    for turn in detail.turns where !turn.running { keepOpen(turn.id) }
    let page = merged(detail.turns)
    if let first = detail.turns.first?.id, let at = turns.firstIndex(where: { $0.id == first }) {
      if at == 0 { hasOlder = detail.hasMoreTurns }
      turns = turns[..<at] + page + newer
    } else {
      turns = page + newer
      hasOlder = detail.hasMoreTurns
    }
    for (id, tool) in sinceRead.tools where turns.contains(where: { $0.id == id && $0.running }) { put(tool, into: id) }
    let there = Set(turns.map(\.id))
    for id in live.keys where !there.contains(id) { live[id] = nil }
    phase = .ready
    lastAnswerAt = .now
    onRead()
    dropConfirmed()
    settleDelivered()
    show()
    // What had come before the page was left, and was not yet let out.
    if live.values.contains(where: \.text.behind) { flushSoon() }
  }

  /// A running turn may be further along here than in the snapshot, or already finished.
  private func merged(_ fresh: [Turn]) -> [Turn] {
    fresh.map { turn in
      guard turn.running else {
        live[turn.id] = nil
        return turn
      }
      if let mine = turns.first(where: { $0.id == turn.id }), !mine.running { return mine }
      if live[turn.id].map({ $0.text.length >= turn.response.utf16.count }) ?? false { return turn }
      live[turn.id] = (StreamedText(turn.response), GrowingMarkdown())
      return turn
    }
  }

  // MARK: Events

  private func take(_ event: SessionEvent) {
    switch event {
    case .turnStarted(let turn):
      guard !cast.contains(turn.id), !turns.contains(where: { $0.id == turn.id }) else { return }
      sinceRead.turns.insert(turn.id)
      turns.append(turn)
      if turn.running { live[turn.id] = (StreamedText(turn.response), GrowingMarkdown()) } else { built[turn.id] = ChatRows.rows(of: turn) }
      dropConfirmed()
      show()
    case .turnDone(let turn):
      guard !cast.contains(turn.id) || turns.contains(where: { $0.id == turn.id }) else { return }
      keepOpen(turn.id)
      let i = turns.firstIndex { $0.id == turn.id }
      sinceRead.turns.insert(turn.id)
      // Parsed as a whole once; rows that came out the same are not drawn again.
      live[turn.id] = nil
      built[turn.id] = ChatRows.rows(of: turn)
      if let i { turns[i] = turn } else { turns.append(turn) }
      dropConfirmed()
      show()
    case .delta(let id, let text, let end):
      guard let fit = live[id]?.text.add(text, end: end) else {
        // Of a turn that is over: the last pieces can be told after its end.
        if !turns.contains(where: { $0.id == id && !$0.running }) { scheduleReload() }
        return
      }
      switch fit {
      case .added: flushSoon()
      case .known: break
      case .gap: scheduleReload(after: 0)
      }
    case .tool(let id, let tool):
      if reading { sinceRead.tools.append((id, tool)) }
      put(tool, into: id)
      flushSoon()
    case .asked(let ask):
      sinceRead.asked.insert(ask.id)
      if !asks.contains(where: { $0.id == ask.id }) { asks.append(ask) }
      show(onlyTail: true)
    case .settled(let id):
      sinceRead.settled.insert(id)
      sinceRead.asked.remove(id)
      asks.removeAll { $0.id == id }
      show(onlyTail: true)
    case .cut(let now):
      sinceRead.cut = .some(now)
      if cutOff != now { cutOff = now }
    case .running(let on):
      sinceRead.running = on
      if on != running { running = on }
      if !on { scheduleReload() }
    case .changed:
      scheduleReload()
    }
  }

  private func put(_ tool: ToolEvent, into id: String) {
    guard let i = turns.firstIndex(where: { $0.id == id }) else { return }
    var list = turns[i].tools
    if let at = list.firstIndex(where: { $0.id == tool.id }) { list[at] = tool } else { list.append(tool) }
    turns[i].toolEvents = Self.encode(list)
  }

  private static func encode(_ tools: [ToolEvent]) -> String {
    let raw = tools.map { ["id": $0.id, "name": $0.name, "summary": $0.summary, "status": $0.status] }
    return (try? String(decoding: JSONEncoder().encode(raw), as: UTF8.self)) ?? "[]"
  }

  /// Pieces come up to a hundred times a second; the screen is brought up to date sixteen times.
  private func flushSoon() {
    guard flush == nil else { return }
    flush = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(60))
      await Stillness.rest()
      guard let self, !Task.isCancelled else { return }
      flush = nil
      for id in live.keys { live[id]?.text.letOut(flows ? 0.3 : 1) }
      show(onlyTail: true)
      if live.values.contains(where: \.text.behind) { flushSoon() }
    }
  }

  /// Off when the phone is asked for less movement.
  @ObservationIgnored var flows = true

  // MARK: Rows

  /// `onlyTail`: nothing but a running turn has changed.
  private func show(onlyTail: Bool = false) {
    if !onlyTail || cut > turns.count {
      cut = turns.firstIndex { $0.running } ?? turns.count
      var out: [ChatRow] = []
      out.reserveCapacity(settled.count + 16)
      lastDay = nil
      for turn in turns[..<cut] { add(turn, to: &out) }
      mark(expired: askable, in: &out)
      if out != settled { settled = out }
      settledDay = lastDay
    }
    lastDay = settledDay
    var out: [ChatRow] = []
    for turn in turns[cut...] { add(turn, to: &out) }
    mark(expired: askable, in: &out)
    // Of no turn at all.
    out += cards.lazy.filter { $0.turn == nil }.map(Self.row)
    out += queued.map { q in ChatRow(id: "queue-\(q.id)", kind: .queued(q, from: q.typed ? nil : named(Sent(kind: .session, from: q.sourceThreadId, text: Sent.bare(q.prompt))))) }
    let sends = outgoing.contains { $0.state == .sending }
    if sends != sending { sending = sends }
    out += outgoing.map { ChatRow(id: "out-\($0.id)", kind: .outgoing($0)) }
    if out != tail { tail = out }
    revision += 1
  }

  /// A sent message stays the row it was when the Mac confirms it: nothing is put in anew under the reader's eyes.
  private var sameRow: [String: String] = [:]

  private func add(_ turn: Turn, to out: inout [ChatRow]) {
    if let at = ServerDate.parse(turn.createdAt) {
      let start = Calendar.current.startOfDay(for: at)
      if start != lastDay {
        lastDay = start
        out.append(ChatRow(id: "day-\(turn.id)", kind: .day(start)))
      }
    }
    var rows: [ChatRow]
    if turn.running {
      var now = live[turn.id] ?? (StreamedText(turn.response), GrowingMarkdown())
      rows = ChatRows.rows(of: turn, blocks: now.markdown.update(now.text.shown), asks: !asks.isEmpty)
      live[turn.id] = now
    } else {
      if built[turn.id] == nil { built[turn.id] = ChatRows.rows(of: turn) }
      rows = built[turn.id]!
      if let row = sameRow[turn.id] { rows = rows.map { if case .user = $0.kind { ChatRow(id: row, kind: $0.kind, turnID: $0.turnID) } else { $0 } } }
    }
    rows = rows.map {
      switch $0.kind {
      case .sent(let one): return ChatRow(id: $0.id, kind: .sent(named(one)), turnID: $0.turnID)
      case .report(let report):
        // The way to its session stands on its page.
        if let id = report.from, nameOf(id) == nil { meet(id) }
        return $0
      default: return $0
      }
    }
    out += unfolded.isEmpty ? rows : unfold(turn, rows)
    if turn.role != "user" { out += cards.lazy.filter { $0.turn == turn.id }.map(Self.row) }
    // One that belongs to no turn stands below the latest answer, as on the Mac.
    let loose = links[""] == nil || turns.last { $0.role != "user" && $0.role != "system" }?.id != turn.id ? [] : links[""] ?? []
    for link in (links[turn.id] ?? []) + loose {
      let name = nameOf(link.to)
      if name == nil { meet(link.to) }
      out.append(ChatRow(id: "link-\(link.id)", kind: .went(link.said(name), to: name == nil ? nil : link.to), turnID: turn.id))
    }
  }
  @ObservationIgnored private var cards: [Card] = []
  private static func row(_ card: Card) -> ChatRow { ChatRow(id: "card-\(card.id)", kind: .card(card), turnID: card.turn ?? "") }

  /// Nil when it went out. A tick is shown at once and taken back when the Mac does not take it.
  func act(on card: String, _ what: CardAct) async -> String? {
    let before = cards
    if let i = cards.firstIndex(where: { $0.id == card }) {
      if what.type == "toggle_check", let item = what.itemId { cards[i].checked[item] = what.checked }
      if what.type == "dismiss" { cards.remove(at: i) }
      show()
    }
    do { try await source.act(on: card, of: sessionID, what) } catch {
      cards = before
      show()
      scheduleReload(after: 0)
      return (error as? BridgeError)?.text ?? "보내지 못했습니다."
    }
    scheduleReload()
    return nil
  }
  @ObservationIgnored private var links: [String: [SessionLink]] = [:]

  /// The names of other sessions. Asked for with every drawing, since a session can get another name.
  @ObservationIgnored var nameOf: (String) -> String? = { _ in nil }
  /// Sessions this phone has not heard of, told once each: they may be among those that were put away.
  @ObservationIgnored var onStranger: () -> Void = {}
  @ObservationIgnored private var strangers: Set<String> = []
  private func named(_ sent: Sent) -> Sent {
    guard let id = sent.from else { return sent }
    var sent = sent
    sent.name = nameOf(id)
    if sent.name == nil { meet(id) }
    return sent
  }
  private func meet(_ id: String) { if strangers.insert(id).inserted { onStranger() } }
  /// The names have come.
  func nameAnew() { if phase == .ready { show() } }

  // MARK: What was done, below its line

  enum Folded: Equatable { case loading, open(TurnRest.Body), failed(String) }
  @ObservationIgnored private var unfolded: [String: Folded] = [:]
  /// Shown in place; all of them stand on a page of their own.
  static let steps = 12

  func unfold(_ id: String) {
    if unfolded[id] != nil { unfolded[id] = nil; return show() }
    unfolded[id] = .loading
    show()
    guard let turn = turns.first(where: { $0.id == id }), !turn.running else { return }
    fill(id)
  }

  /// Opened while it ran, out of what had come over the stream. The finished turn comes without it.
  private func keepOpen(_ id: String) {
    guard unfolded[id] == .loading, let old = turns.first(where: { $0.id == id }), old.running else { return }
    unfolded[id] = .open(TurnRest.Body(thinking: "", toolEvents: old.toolEvents))
    fill(id)
  }

  private func fill(_ id: String) {
    Task {
      do {
        let rest = try await source.rest(of: id, in: sessionID).turn
        if unfolded[id] != nil { unfolded[id] = .open(rest) }
      } catch { if unfolded[id] == .loading { unfolded[id] = .failed((error as? BridgeError)?.text ?? BridgeError.unreachable.text) } }
      show()
    }
  }

  private func unfold(_ turn: Turn, _ rows: [ChatRow]) -> [ChatRow] {
    guard let state = unfolded[turn.id], let i = rows.firstIndex(where: { if case .tools = $0.kind { true } else { false } }), case .tools(let id, let count, let errors, let now, _) = rows[i].kind else { return rows }
    var out = rows
    out[i] = ChatRow(id: rows[i].id, kind: .tools(turnID: id, count: count, errors: errors, live: now, open: true), turnID: turn.id)
    var below: [ChatRow] = []
    func add(_ tools: [ToolEvent]) {
      for tool in tools.suffix(Self.steps) { below.append(ChatRow(id: "\(turn.id)#step-\(tool.id)", kind: .step(tool), turnID: turn.id)) }
      if tools.count > Self.steps { below.append(ChatRow(id: "\(turn.id)#allsteps", kind: .allSteps(tools.count), turnID: turn.id)) }
    }
    switch state {
    case .loading: if turn.running { add(turn.tools) }
    case .failed(let why): below.append(ChatRow(id: "\(turn.id)#nosteps", kind: .note(why), turnID: turn.id))
    case .open(let rest):
      if !rest.thinking.isEmpty { below.append(ChatRow(id: "\(turn.id)#thought", kind: .thought(rest.thinking), turnID: turn.id)) }
      add((try? JSONDecoder().decode([ToolEvent].self, from: Data(rest.toolEvents.utf8))) ?? [])
    }
    out.insert(contentsOf: below, at: i + 1)
    return out
  }

  /// Not while a message is already on its way: a second tap would ask twice.
  private var askable: String? { outgoing.isEmpty && queued.isEmpty ? ChatRows.lastExpired(turns) : nil }

  private func mark(expired id: String?, in rows: inout [ChatRow]) {
    guard let id, let i = rows.lastIndex(where: { $0.turnID == id }), case .expired(let text, _) = rows[i].kind else { return }
    rows[i] = ChatRow(id: rows[i].id, kind: .expired(text, last: true), turnID: id)
  }

  func text(ofTurn id: String) -> String {
    guard let turn = turns.first(where: { $0.id == id }) else { return "" }
    if let now = live[id] { return now.text.text }
    guard turn.role == "user" else { return turn.response }
    if case .sent(let one)? = ChatRows.rows(of: turn).first?.kind { return one.text }
    return ChatRows.attachments(turn).0
  }

  func loadOlder() async {
    guard hasOlder, !loadingOlder, let first = turns.first?.id else { return }
    loadingOlder = true
    defer { loadingOlder = false }
    guard let page = try? await source.older(sessionID, before: first) else { return }
    let parsed = await Self.build(page.turns)
    guard turns.first?.id == first else { return }
    built.merge(parsed) { $1 }
    turns = page.turns + turns
    hasOlder = page.hasMoreTurns
    show()
  }

  // MARK: Sending

  func send(_ text: String, pictures: [Enclosed]) {
    let said = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !said.isEmpty || !pictures.isEmpty else { return }
    rewound = nil
    var message = Outgoing(id: UUID().uuidString, text: said.isEmpty ? pictures.contains { $0.name == nil } ? "이 사진을 봐 주세요." : "이 파일을 봐 주세요." : said, pictures: pictures)
    message.before = Set(turns.lazy.filter { $0.role == "user" }.map(\.id)).union(queued.map(\.id))
    outgoing.append(message)
    show()
    Task { await deliver(message.id) }
  }

  func retry(_ id: String) {
    // Twice in a row, its pictures would go up twice.
    guard let out = outgoing.first(where: { $0.id == id }), out.state != .sending else { return }
    change(id) { $0.state = .sending }
    Task { await deliver(id) }
  }

  func discard(_ id: String) {
    outgoing.removeAll { $0.id == id }
    show()
  }

  private func change(_ id: String, _ body: (inout Outgoing) -> Void) {
    guard let i = outgoing.firstIndex(where: { $0.id == id }) else { return }
    body(&outgoing[i])
    show()
  }

  private func deliver(_ id: String) async {
    guard var message = outgoing.first(where: { $0.id == id }) else { return }
    change(id) { $0.state = .sending }
    do {
      // Those that are up already are not sent again.
      for (i, picture) in message.pictures.enumerated().dropFirst(message.uploaded.count) {
        let path = try await source.upload(name: picture.name ?? "photo-\(i + 1).jpg", picture.data).path
        message.uploaded.append(path)
        change(id) { $0.uploaded.append(path) }
      }
      if busyMode == nil { busyMode = try await source.busyMode() }
      _ = try await source.send(message.text, attachments: message.uploaded, id: message.id, to: sessionID, mode: busyMode ?? .queue)
      delivered.insert(id)
      await read()
    } catch BridgeError.unregistered {
      change(id) { $0.state = .failed(BridgeError.unregistered.text) }
      onUnregistered()
    } catch {
      change(id) { $0.state = .failed((error as? BridgeError)?.text ?? "보내지 못했습니다.") }
    }
  }

  private func settleDelivered() {
    outgoing.removeAll { sinceRead.delivered.contains($0.id) }
    delivered.subtract(sinceRead.delivered)
  }

  /// The turn of a message can come over the stream before the answer to the request that sent it. It is one that was
  /// not there when the message was written: the same words may have been sent before.
  private func dropConfirmed() {
    guard !outgoing.isEmpty else { return }
    var taken: Set<String> = [], gone: Set<String> = []
    // One that failed can have arrived all the same, but a turn belongs first to one that is on its way.
    for out in outgoing.filter({ $0.state == .sending }) + outgoing.filter({ $0.state != .sending }) {
      if let turn = turns.last(where: { t in
        guard t.role == "user", t.sourceKind == nil, !out.before.contains(t.id), !taken.contains(t.id) else { return false }
        let (text, files) = ChatRows.attachments(t)
        return text == out.text && files.count == out.pictures.count
      }) {
        taken.insert(turn.id)
        sameRow[turn.id] = "out-\(out.id)"
        gone.insert(out.id)
      } else if out.state != .sending, let waits = queued.first(where: { $0.typed && !out.before.contains($0.id) && !taken.contains($0.id) && ($0.prompt == out.text || $0.prompt.hasPrefix(out.text + "\n")) }) {
        taken.insert(waits.id)
        gone.insert(out.id)
      }
    }
    outgoing.removeAll { gone.contains($0.id) }
  }

  /// A message that waits for the end of the run: sent at once, or not at all. Nil when it went well.
  func settleQueued(_ id: String, send: Bool) async -> String? {
    // Once is enough: the second tap would be told that the message is gone.
    guard settling.insert(id).inserted else { return nil }
    defer { settling.remove(id) }
    var said: String?
    do {
      if send { try await source.sendQueued(id, of: sessionID) } else { try await source.dropQueued(id, of: sessionID) }
    } catch BridgeError.server(404, _) {
      said = "이 메시지는 이미 전달됐거나 맥에서 취소됐습니다."
    } catch {
      // The Mac may have put it to the front when it could not send it.
      scheduleReload(after: 0)
      return (error as? BridgeError)?.text ?? "보내지 못했습니다."
    }
    sinceRead.unqueued.insert(id)
    queued.removeAll { $0.id == id }
    show()
    await read()
    // The run that is stopped for it takes its time to end. Should it not end, the message waits again.
    if send { late = Task { [weak self] in try? await Task.sleep(for: .seconds(6)); if !Task.isCancelled { self?.scheduleReload(after: 0) } } }
    return said
  }
  @ObservationIgnored private var settling: Set<String> = []
  @ObservationIgnored private var late: Task<Void, Never>?

  /// Goes on with what was cut off, or lets it lie.
  func settleCut(goOn: Bool) async -> String? {
    do {
      if goOn { try await source.goOn(sessionID) } else { try await source.leaveCut(sessionID) }
    } catch { 
      scheduleReload(after: 0)
      return (error as? BridgeError)?.text ?? "보내지 못했습니다."
    }
    // Going on can also mean waiting for the run before it to end: then the Mac says so, and the line stays.
    if !goOn {
      cutOff = nil
      sinceRead.cut = .some(nil)
    }
    await read()
    return nil
  }

  /// Taken back just now, and can be put back until something new is said.
  private(set) var rewound: Rewound?
  func howMany(from turn: String) -> Int? { turns.firstIndex { $0.id == turn }.map { turns.count - $0 } }

  func rewind(to turn: String) async -> String? {
    do { rewound = try await source.rewind(sessionID, to: turn) } catch { return (error as? BridgeError)?.text ?? "되돌리지 못했습니다." }
    era += 1
    if let at = turns.firstIndex(where: { $0.id == turn }) {
      for gone in turns[at...] { cast.insert(gone.id); live[gone.id] = nil }
      turns.removeSubrange(at...)
      show()
    }
    await read()
    return nil
  }
  func undoRewind() async -> String? {
    guard let token = rewound?.undoToken else { return nil }
    do { try await source.undoRewind(sessionID, token) } catch {
      if case .server(404, _) = error as? BridgeError { rewound = nil }
      return (error as? BridgeError)?.text ?? "되돌리기를 취소하지 못했습니다."
    }
    rewound = nil
    era += 1
    cast = []
    await read()
    return nil
  }
  /// How often the conversation was taken back or put back, and what was taken out of it: the end of an answer that
  /// was still being written can be told after it is gone.
  @ObservationIgnored private var era = 0
  @ObservationIgnored private var cast: Set<String> = []

  func stop() async -> String? {
    do { try await source.stop(sessionID); return nil } catch { return (error as? BridgeError)?.text ?? "멈추지 못했습니다." }
  }

  // MARK: Asks

  static let ended = "이미 끝난 요청입니다."

  /// Answered elsewhere in the app.
  func over(_ ask: Ask) {
    sinceRead.settled.insert(ask.id)
    asks.removeAll { $0.id == ask.id }
  }

  /// Nil when it went out, otherwise what to tell the user.
  func settle(_ ask: Ask, _ send: @Sendable () async throws -> Void) async -> String? {
    do {
      try await send()
      over(ask)
      return nil
    } catch BridgeError.server(404, _) {
      over(ask)
      return Self.ended
    } catch { return (error as? BridgeError)?.text ?? "보내지 못했습니다." }
  }
}
