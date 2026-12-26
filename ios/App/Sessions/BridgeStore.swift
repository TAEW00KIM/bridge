import Foundation
import Observation

/// The Mac this phone belongs to: whether it lets the phone in, and its sessions.
@MainActor @Observable
final class BridgeStore {
  enum Access: Equatable { case noAddress, unregistered, open }

  private(set) var access: Access
  private(set) var client: BridgeClient?
  /// Newest first.
  private(set) var items: [BoardItem] = []
  /// The same in the order of the Mac, laid into its folders.
  private(set) var groups: [FolderGroup] = []
  private(set) var projects: [Project] = []
  @ObservationIgnored private var listed: [BoardItem] = []
  private(set) var loaded = false
  /// Nil while the Mac answers.
  private(set) var problem: String?
  private(set) var lastAnswerAt: Date?

  @ObservationIgnored private var link: Task<Void, Never>?
  @ObservationIgnored private var refresh: Task<Void, Never>?
  @ObservationIgnored private var chats: [String: ChatStore] = [:]
  private static let addressKey = "address"

  init() {
    var saved = UserDefaults.standard.string(forKey: Self.addressKey)
    #if DEBUG
      if let given = UserDefaults.standard.string(forKey: "tryAddress") { saved = given }
    #endif
    if let address = saved.flatMap(BridgeAddress.init) {
      // Also for one that was set before there was a share sheet.
      Common.address = address.url.absoluteString
      let client = BridgeClient(address)
      self.client = client
      access = client.hasKey ? .open : .unregistered
    } else {
      access = .noAddress
    }
  }

  func use(_ address: BridgeAddress) {
    if let old = client, old.address != address { Push.shared.leave(old); Live.shared.leave() }
    UserDefaults.standard.set(address.url.absoluteString, forKey: Self.addressKey)
    Common.address = address.url.absoluteString
    close()
    chats = [:]
    forgetLists()
    loaded = false
    problem = nil
    lastAnswerAt = nil
    let client = BridgeClient(address)
    self.client = client
    access = client.hasKey ? .open : .unregistered
    open()
  }

  func registered() { access = .open; open() }
  func changeAddress() { close(); access = .noAddress }
  /// The address stays as it was after all.
  func keepAddress() {
    guard access == .noAddress, let client else { return }
    access = client.hasKey ? .open : .unregistered
    open()
  }
  /// The user takes this phone away from the Mac. Its notifications have been ended before (Push.signOff).
  func disconnect() {
    guard let old = client else { return }
    shutOut()
    old.end()
    client = BridgeClient(old.address)
  }

  private func shutOut() {
    Live.shared.leave()
    // The Mac has ended the registration. What was read belongs to a phone that may see it.
    close()
    client?.forgetKey()
    forgetLists()
    chats = [:]
    loaded = false
    access = .unregistered
    // However it came to this: with the next registration notifications can be had again.
    Push.shared.signedOff()
  }

  private func forgetLists() {
    items = []
    listed = []
    groups = []
    projects = []
    bots = []
    catalog = nil
    settings = nil
    known = nil
    epoch += 1
    underWay = 0
    lastChange = nil
    peeked = nil
    others = [:]
    meeting?.cancel()
    meeting = nil
  }

  func open() {
    guard access == .open, let client else { return }
    link?.cancel()
    link = Task { [weak self] in
      var wait = 0.5
      while !Task.isCancelled {
        do {
          for try await events in client.events(of: nil) {
            guard let self else { return }
            if events.isEmpty { wait = 0.5; refreshSoon(0); Task { await self.catalog == nil ? self.loadSettings() : self.loadModels(anew: true) } } else if events.contains(where: Self.touchesList) { refreshSoon(0.6) }
            if events.contains(where: { $0.contains("\"settings_changed\"") }) { Task { await self.loadModels(anew: true) } }
          }
        } catch BridgeError.unregistered {
          self?.shutOut()
          return
        } catch {
          if !Task.isCancelled { self?.problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
        }
        guard let self, !Task.isCancelled else { return }
        if problem == nil { problem = BridgeError.unreachable.text }
        try? await Task.sleep(for: .seconds(wait))
        wait = min(wait * 2, 15)
      }
    }
    if let opened { chats[opened]?.open() }
  }

  func close() {
    link?.cancel()
    link = nil
    refresh?.cancel()
    refresh = nil
    for chat in chats.values { chat.close() }
  }

  /// The session on the screen.
  @ObservationIgnored var opened: String?

  private nonisolated static func touchesList(_ event: String) -> Bool {
    ["threads_changed", "run_state", "permission_", "thread_updated", "projects_changed"].contains { event.contains($0) }
  }

  func refreshSoon(_ seconds: Double) {
    guard refresh == nil else { return }
    refresh = Task { [weak self] in
      if seconds > 0 { try? await Task.sleep(for: .seconds(seconds)) }
      guard let self, !Task.isCancelled else { return }
      refresh = nil
      await load()
    }
  }

  /// Reads can end in another order than they began: an older one must not take away what a newer one has brought.
  @ObservationIgnored private var asked = 0
  @ObservationIgnored private var shown = 0

  func load() async {
    guard let client else { return }
    asked += 1
    let mine = asked
    do {
      async let folders = try? client.projects()
      async let helpers = try? client.bots()
      let board = try await client.board()
      let found = await folders, bots = await helpers
      await Stillness.rest()
      guard client === self.client, access == .open, mine > shown else { return }
      shown = mine
      if let found, found != projects { projects = found }
      if let bots, bots != self.bots { self.bots = bots }
      lay(board.items.map(withoutAnswered))
      loaded = true
      problem = nil
      lastAnswerAt = .now
    } catch is CancellationError {
    } catch BridgeError.unregistered {
      shutOut()
    } catch {
      problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text
    }
  }

  private func lay(_ next: [BoardItem]) {
    // Another name, a new session, or one that is gone: lines that name it are written anew.
    let renamed = !listed.isEmpty && Dictionary(listed.map { ($0.id, $0.thread.title) }) { a, _ in a } != Dictionary(next.map { ($0.id, $0.thread.title) }) { a, _ in a }
    defer {
      if renamed { for chat in chats.values { chat.nameAnew() } }
      if strangersLeft { meetStrangers() }
    }
    listed = next
    // It is among the others again: when it is put away the next time, the page is left as with any other.
    if let id = peeked?.id, next.contains(where: { $0.id == id }) { peeked = nil }
    let newest = next.sorted { $0.thread.updatedAt > $1.thread.updatedAt }
    if newest != items { items = newest }
    Live.shared.tell(newest)
    let laid = Folders.groups(projects, next)
    if laid != groups { groups = laid }
  }
  /// As the drawer shows them while something is looked for.
  func groups(finding words: String) -> [FolderGroup] { words.isEmpty ? groups : Folders.groups(projects, listed, finding: words) }
  private(set) var bots: [Bot] = []
  /// Conversations of a bot the list of bots does not have: the Mac is too old to tell of them.
  var loneTalks: [BoardItem] { let known = Set(bots.map(\.id)); return items.filter { $0.thread.botID.map { !known.contains($0) } ?? false } }
  /// Opens the conversation that is in use with a bot, and makes one when there is none.
  private(set) var making = false
  /// `on` tells whether its schedule runs: the bot is there also when that could not be turned on.
  func make(name: String, in project: String, _ template: BotTemplate, values: String, _ timed: BotTemplate.Timed?, on: Bool) async throws -> (talk: String, on: Bool) {
    guard let client else { throw BridgeError.unreachable }
    guard !making else { throw BridgeError.refused("다른 봇을 만드는 중입니다.") }
    making = true
    defer { making = false }
    let all = try await readModels(client), with = template.with
    var usual = all.usual(in: project)
    if let id = with.provider {
      // Never the model of one with the name of another.
      guard let one = all.providers.first(where: { $0.id == id && $0.installed != false }), let model = one.usualModel else { throw BridgeError.refused("맥에 이 봇을 돌릴 에이전트(\(id == "claude" ? "Claude" : id))가 없습니다.") }
      usual = Providers.with(one, model.id, in: project)
    }
    guard let provider = with.provider ?? usual.primary_provider, let model = with.model ?? usual.primary_model else { throw BridgeError.refused("맥에 쓸 수 있는 에이전트가 없습니다.") }
    // As the Mac has them now: one of the same name that this phone has not heard of is not the one made here.
    let before = Set(try await client.bots().map(\.id))
    let made: (bot: String, talk: String)
    do {
      made = try await client.make(NewBot(name: name, project_id: project, provider: provider, model: model, effort: with.effort ?? usual.primary_effort ?? "medium", role: template.role, values: values, claude_perm_mode: with.mode?.rawValue, drafted: template.drafted ? true : nil, schedules: timed.map { [$0] } ?? []))
    } catch BridgeError.unreachable {
      // The answer was lost, and perhaps only the answer: pressed again, there would be two of it.
      let now: [Bot]
      do { now = try await client.bots() } catch { throw BridgeError.refused("연결이 끊겨 만들어졌는지 확인하지 못했습니다. 연결되면 봇 목록을 먼저 봐 주세요.") }
      guard let there = now.first(where: { !before.contains($0.id) && $0.name == name }), let talk = there.home else { throw BridgeError.unreachable }
      made = (there.id, talk)
    }
    var runs = false
    if on, let one = try? await client.bot(made.bot).schedules.first {
      if (try? await client.change(schedule: one.id, on: true)) != nil { runs = true }
      // Perhaps only the answer was lost.
      else { runs = (try? await client.bot(made.bot).schedules.first?.enabled) ?? false }
    }
    await load()
    return (made.talk, runs)
  }
  func openTalk(with bot: Bot) async throws -> String {
    if let home = bot.home, items.contains(where: { $0.id == home }) { return home }
    guard let client else { throw BridgeError.unreachable }
    let id = try await client.openTalk(with: bot.id)
    await load()
    guard item(id) != nil else { throw BridgeError.refused(problem ?? "이 세션을 목록에서 찾지 못했습니다.") }
    return id
  }

  /// Requests that are over. An answer of the Mac that was on its way before must not bring them back.
  @ObservationIgnored private var answered: Set<String> = []
  private static func name(_ ask: Ask) -> String { "\(ask.threadId) \(ask.id) \(ask.createdAt)" }
  private func withoutAnswered(_ item: BoardItem) -> BoardItem {
    guard item.pendingPermissions.contains(where: { answered.contains(Self.name($0)) }) else { return item }
    var item = item
    item.pendingPermissions.removeAll { answered.contains(Self.name($0)) }
    return item
  }
  private func over(_ ask: Ask) {
    answered.insert(Self.name(ask))
    chats[ask.threadId]?.over(ask)
    lay(listed.map(withoutAnswered))
  }

  func chat(_ id: String) -> ChatStore? {
    if let known = chats[id] { return known }
    guard let client else { return nil }
    let made = ChatStore(id, source: client)
    #if DEBUG
      made.onRead = { FrameLog.note("read") }
    #endif
    made.onUnregistered = { [weak self] in self?.shutOut() }
    made.nameOf = { [weak self] in self?.title(of: $0) }
    made.onStranger = { [weak self] in self?.meetStrangers() }
    if chats.count >= 8, let old = chats.keys.first(where: { $0 != opened }) {
      chats[old]?.close()
      chats[old] = nil
    }
    chats[id] = made
    return made
  }

  func item(_ id: String) -> BoardItem? { items.first { $0.id == id } ?? (peeked?.id == id ? peeked : nil) }

  /// Also of a session that was put away.
  func title(of id: String) -> String? { items.first { $0.id == id }?.thread.title ?? others[id]?.title }
  private var others: [String: SessionInfo] = [:]
  @ObservationIgnored private var meeting: Task<Void, Never>?
  /// Asked for while the last answer was on its way, or the Mac did not answer: again with the next list.
  @ObservationIgnored private var strangersLeft = false
  func meetStrangers() {
    guard meeting == nil, let client else { return strangersLeft = true }
    strangersLeft = false
    meeting = Task { [weak self] in
      let found = try? await client.everyone()
      guard let self, client === self.client else { return }
      meeting = nil
      guard let found else { return strangersLeft = true }
      others = Dictionary(found.map { ($0.id, $0) }) { a, _ in a }
      for chat in chats.values { chat.nameAnew() }
      if strangersLeft { meetStrangers() }
    }
  }
  /// Whether there is a session to go to.
  func visit(_ id: String) -> Bool {
    if items.contains(where: { $0.id == id }) { return true }
    guard let other = others[id] else { return false }
    peek(other)
    return true
  }

  /// A session that was put away and is read all the same. It is in none of the lists.
  private var peeked: BoardItem?
  /// Deleted: its page goes too.
  func gone(_ id: String) async {
    if peeked?.id == id { peeked = nil }
    others[id] = nil
    chats[id]?.close()
    chats[id] = nil
    lay(listed.filter { $0.id != id })
    await load()
  }
  /// With the folder the Mac has deleted all of its sessions.
  func gone(project: String) async {
    if peeked?.thread.projectID == project { peeked = nil }
    let there = Set(others.values.filter { $0.projectID == project }.map(\.id)).union(listed.filter { $0.thread.projectID == project }.map(\.id))
    for id in there { others[id] = nil; chats[id]?.close(); chats[id] = nil }
    lay(listed.filter { $0.thread.projectID != project })
    await load()
  }
  func peek(_ session: SessionInfo) {
    peeked = BoardItem(thread: session, project: projects.first { $0.id == session.projectID }, pendingPermissions: [], lastTurn: nil, lastPrompt: nil, branch: nil)
  }

  // MARK: Who waits, who works

  /// Who has waited longest comes first, here as in the drawer and among the requests themselves.
  var waiting: [BoardItem] { Self.waiting(items) }
  static func waiting(_ items: [BoardItem]) -> [BoardItem] {
    items.filter { !$0.pendingPermissions.isEmpty }.sorted { ($0.pendingPermissions.map(\.createdAt).min() ?? "") < ($1.pendingPermissions.map(\.createdAt).min() ?? "") }
  }
  var working: [BoardItem] { items.filter { $0.thread.running && $0.pendingPermissions.isEmpty } }
  /// Ended since the user last looked.
  func isNews(_ item: BoardItem) -> Bool {
    !item.thread.running && item.pendingPermissions.isEmpty && item.lastTurn?.role != "user" && item.thread.updatedAt > (seen[item.id] ?? since)
  }

  private(set) var seen: [String: String] = UserDefaults.standard.dictionary(forKey: "seen") as? [String: String] ?? [:]
  /// What ended before the app was there is not news.
  @ObservationIgnored private let since: String = {
    if let s = UserDefaults.standard.string(forKey: "newsSince") { return s }
    let now = Date.now.ISO8601Format(.init(includingFractionalSeconds: true))
    UserDefaults.standard.set(now, forKey: "newsSince")
    return now
  }()

  func look(at id: String) {
    guard let at = item(id)?.thread.updatedAt, seen[id] != at else { return }
    seen[id] = at
    UserDefaults.standard.set(seen, forKey: "seen")
  }

  /// Sessions whose conversation is being made shorter.
  private(set) var compacting: Set<String> = []
  func compact(_ id: String) async -> String? {
    guard let client, compacting.insert(id).inserted else { return nil }
    defer { compacting.remove(id) }
    do { try await client.compact(id); return nil } catch is CancellationError { return nil } catch BridgeError.unreachable {
      // The phone lost the connection; the Mac goes on with it all the same.
      return "연결이 끊겨 결과를 듣지 못했습니다. 맥에서는 계속 줄이고 있을 수 있습니다."
    } catch { return (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
  }

  /// The Mac takes a new name or a pin for something new in the session. What the user did is no news to them.
  func load(after id: String, wasNews: Bool) async {
    await load()
    if !wasNews { look(at: id) }
  }

  /// Nil when it went out, otherwise what to tell the user.
  func settle(_ ask: Ask, _ send: @Sendable () async throws -> Void) async -> String? {
    if let chat = chats[ask.threadId], opened == ask.threadId {
      let failed = await chat.settle(ask, send)
      if failed == nil || failed == ChatStore.ended { over(ask) }
      await load()
      return failed
    }
    do {
      try await send()
      over(ask)
      await load()
      return nil
    } catch BridgeError.server(404, _) {
      over(ask)
      await load()
      return ChatStore.ended
    } catch { return (error as? BridgeError)?.text ?? "보내지 못했습니다." }
  }

  // MARK: What the Mac is set to

  /// As the user has just set it here, before the Mac has said so.
  private(set) var settings: MacSettings?
  /// As the Mac told it last.
  @ObservationIgnored private var known: MacSettings?
  @ObservationIgnored private var lastChange: Task<String?, Never>?
  /// Of all that is read only the newest counts, and nothing that was asked for before a change was through.
  @ObservationIgnored private var readings = 0
  @ObservationIgnored private var newest = 0
  @ObservationIgnored private var underWay = 0
  /// Another Mac, or none: what is still on its way no longer counts.
  @ObservationIgnored private var epoch = 0

  func loadSettings() async {
    guard underWay == 0, let client else { return }
    readings += 1
    let turn = readings, mine = epoch
    guard let found = try? await client.settings(), mine == epoch, access == .open, underWay == 0, turn > newest else { return }
    newest = turn
    take(found)
  }
  private func take(_ now: MacSettings) {
    known = now
    if settings != now { settings = now }
    // An open conversation has read it when it was joined, and the next message goes by it.
    for chat in chats.values { chat.now(now.general.busySendMode) }
  }
  /// Nil when the Mac has it. One goes after the other, or the Mac could keep the earlier of two.
  func change(_ what: MacSettings.Change) async -> String? {
    guard let client, let before = settings else { return BridgeError.unreachable.text }
    settings = before.with(what)
    underWay += 1
    let last = lastChange, mine = epoch
    let job = Task { [weak self] () -> String? in
      _ = await last?.value
      let answer: Result<MacSettings, any Error>
      do { answer = .success(try await client.change(what)) } catch { answer = .failure(error) }
      guard let self, mine == epoch else { return nil }
      underWay -= 1
      newest = readings
      switch answer {
      case .success(let now):
        // With more on its way, what is shown is already further than this answer.
        if underWay == 0 { take(now) } else { known = now }
        return now.has(what) ? nil : "맥이 이 값을 받지 않았습니다."
      case .failure(let error):
        if case BridgeError.unregistered = error { shutOut(); return nil }
        // Perhaps only the answer was lost.
        if underWay == 0 {
          if let known { take(known) }
          await loadSettings()
          if settings?.has(what) == true { return nil }
        }
        return (error as? BridgeError)?.text ?? BridgeError.unreachable.text
      }
    }
    lastChange = job
    return await job.value
  }

  /// The models of the session's own CLI: another one would start without the conversation.
  var models: [String: [ModelChoice]] { Dictionary((providers?.providers ?? []).map { ($0.id, $0.models) }) { x, _ in x } }
  /// With what the Mac is set to laid over it, also what was set here a moment ago.
  var providers: Providers? { catalog.map { all in settings.map(all.set(as:)) ?? all } }
  private var catalog: Providers?
  @ObservationIgnored private var lastRead = 0
  func loadModels(anew: Bool = false) async {
    guard anew || catalog == nil, let client else { return }
    _ = try? await readModels(client)
  }
  /// Both from the same moment, and as they are at the Mac: the one who begins something goes by these.
  private func readModels(_ client: BridgeClient) async throws -> Providers {
    readings += 1
    let turn = readings, mine = epoch, quiet = underWay == 0
    let now = try await client.providers()
    if mine == epoch, turn > lastRead {
      lastRead = turn
      catalog = now.all
      if let set = now.set, quiet, underWay == 0, turn > newest { newest = turn; take(set) }
    }
    return now.set.map(now.all.set(as:)) ?? now.all
  }

  /// A new session in a folder, as "기본 단독" on the Mac makes it. One at a time: a second tap would make another.
  private(set) var starting: String?
  func start(in project: Project, _ chosen: NewSession? = nil) async throws -> String? {
    guard starting == nil, let client else { return nil }
    starting = project.id
    defer { starting = nil }
    // Read anew: the usual one may have been changed on the Mac. When the Mac does not answer, this says so at once.
    let now = try await readModels(client)
    guard client === self.client, access == .open else { return nil }
    var made = chosen ?? now.usual(in: project.id)
    // Only the copy was asked for: everything else as usual.
    if made.primary_provider == nil { made = now.usual(in: project.id); made.use_worktree = chosen?.use_worktree }
    let id = try await client.start(made)
    await load()
    guard item(id) != nil else { throw BridgeError.server(200, "세션을 만들었지만 목록을 다시 읽지 못했습니다. 연결되면 폴더에 나옵니다.") }
    return id
  }
}
