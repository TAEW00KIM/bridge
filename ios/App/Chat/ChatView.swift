import SwiftUI

/// The conversation with its message field.
struct ChatView: View {
  let chat: ChatStore
  let client: BridgeClient
  let item: BoardItem
  @Environment(BridgeStore.self) private var store
  @Environment(Talk.self) private var talk
  @Environment(\.accessibilityReduceMotion) private var still
  @State private var draft = ""
  /// The keyboard is up. Without it the field stands lower, along the round corners of the screen.
  @State private var typing = false
  @State private var photos: [Photo] = []
  @State private var place = ListPlace()
  @State private var picture: PictureOf?
  @State private var ask: Ask?
  @State private var tools: ToolsOf?
  @State private var report: ReportOf?
  @State private var reading: CodeOf?
  @State private var file: FileOf?
  @State private var problem = ""
  @State private var sent = 0
  @State private var settlingCut = false
  @State private var cutProblem = ""
  @State private var aside: Aside?
  @State private var back: Back?
  @State private var puttingBack = false
  /// What going back put into the field.
  @State private var restored = ""
  /// What stood there before.
  @State private var written = ""

  private struct ToolsOf: Identifiable { let id: String }
  private struct FileOf: Identifiable { let id: String }
  private struct Back: Identifiable { let id: String; let count: Int }
  private struct ReportOf: Identifiable { let id = UUID(); let report: ChildReport }

  /// While the drawer moves, a fraction of a point of its way is told as an inset at the sides. Every row would be
  /// measured anew for it.
  private static func whole(_ insets: EdgeInsets) -> EdgeInsets {
    EdgeInsets(top: insets.top + MessageList.over, leading: insets.leading.rounded(), bottom: insets.bottom, trailing: insets.trailing.rounded())
  }

  var body: some View {
    GeometryReader { space in
      Rows(chat: chat, client: client, place: place, covered: Self.whole(space.safeAreaInsets), actions: actions).equatable().padding(.top, -MessageList.over).ignoresSafeArea()
    }
    .overlay { empty }
    .overlay(alignment: .bottom) { if place.away || place.fresh { downButton.transition(.opacity) } }
    .safeAreaInset(edge: .top, spacing: 0) { if !chat.connected, chat.phase == .ready { behind } }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(alignment: .leading, spacing: 0) {
        if !problem.isEmpty { Text(problem).font(Letters.meta).foregroundStyle(Theme.danger).padding(.horizontal, Space.page).padding(.vertical, 5).frame(maxWidth: .infinity, alignment: .leading).background(Theme.paper) }
        if chat.rewound != nil { wentBack.transition(.opacity) }
        if let cut = chat.cutOff, !chat.running, !chat.sending, chat.asks.isEmpty { lies(cut).transition(.opacity) }
        // A place of its own that ends at the field: what comes up or goes down is cut off there, and is never seen
        // below the field or through the conversation.
        VStack(spacing: 0) {
          if let first = chat.asks.first { asked(first).id(first.id).transition(still ? .asymmetric(insertion: .opacity, removal: .identity) : .move(edge: .bottom)) }
        }
        .frame(maxWidth: .infinity).mask { Rectangle().padding(.top, -22) }.zIndex(1)
        Composer(draft: $draft, photos: $photos, running: chat.running || chat.sending, typing: typing, hint: hint, info: chat.info, onPlace: { place.field = $0 }, onSend: send, onStop: stop, onAside: chat.info?.provider == "codex" ? nil : { askAside(draft) })
          .padding(.horizontal, Space.float).padding(.top, 6).padding(.bottom, typing ? 8 : -10)
          .fades(.bottom)
      }
      .animation(Motion.composer.animation(still: still), value: typing)
      .animation(Motion.ask.animation(still: still), value: chat.asks.first?.id)
    }
    .background(Theme.paper)
    .environment(\.bridgeClient, client)
    .sensoryFeedback(.impact(weight: .light), trigger: sent)
    .sensoryFeedback(.warning, trigger: chat.asks.count) { old, new in new > old }
    .onAppear {
      #if DEBUG
        FrameLog.note("chat appears")
        let tried = UserDefaults.standard.string(forKey: "trySession") != nil
        if tried { UserDefaults.standard.set(UserDefaults.standard.string(forKey: "tryDraft"), forKey: draftKey) }
      #endif
      store.opened = chat.sessionID
      Push.clear(chat.sessionID)
      chat.flows = !still
      chat.open()
      if draft.isEmpty { draft = UserDefaults.standard.string(forKey: draftKey) ?? "" }
    }
    .onDisappear {
      chat.close()
      store.look(at: chat.sessionID)
      if store.opened == chat.sessionID { store.opened = nil }
    }
    // At every letter: the phone may end the app while it is in the background.
    .task { await store.loadModels() }
    // With the keyboard itself and not with the cursor: it can come later, or not at all.
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in if !talk.drawer.isOpen { typing = true } }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in typing = false }
    #if DEBUG
      .task {
        // Plays writing and sending by itself, to be filmed at its real speed.
        guard let words = UserDefaults.standard.string(forKey: "tryPlay") else { return }
        try? await Task.sleep(for: .seconds(2.95))
        guard !Task.isCancelled else { return }
        for c in words { draft.append(c); try? await Task.sleep(for: .milliseconds(38)) }
        try? await Task.sleep(for: .seconds(0.3))
        send()
      }
    #endif
    .onChange(of: draft) { _, now in UserDefaults.standard.set(now.isEmpty ? nil : now, forKey: draftKey) }
    .onChange(of: store.item(chat.sessionID)?.thread.updatedAt, initial: true) { _, _ in store.look(at: chat.sessionID) }
    .onChange(of: chat.asks) { _, now in if let open = ask, !now.contains(where: { $0.id == open.id }) { ask = nil } }
    .sheet(item: $ask) { a in WaitingSheet(only: chat.sessionID, first: a.id) }
    .confirmationDialog(back.map { "이 말부터 \($0.count)개를 대화에서 빼고, 쓴 글을 입력창으로 되돌립니다. 에이전트가 바꾼 파일은 그대로 남습니다.\(chat.running ? " 하던 일도 멈춥니다." : "")" } ?? "", isPresented: Binding(get: { back != nil }, set: { if !$0 { back = nil } }), titleVisibility: .visible, presenting: back) { to in
      Button("되돌리기") { goBack(to: to.id) }
      Button("취소", role: .cancel) {}
    }
    .sheet(item: $tools) { ToolsSheet(turnID: $0.id, sessionID: chat.sessionID, client: client) }
    .fullScreenCover(item: $picture) { PictureViewer(path: $0.path, label: $0.label, preview: $0.preview).environment(\.bridgeClient, client) }
    .sheet(item: $reading) { ReadingSheet(title: $0.title, text: $0.text, mono: $0.mono) }
    .sheet(item: $file) { FileSheet(path: $0.id, session: chat.info ?? item.thread, client: client) }
    .sheet(item: $report) { r in
      let to = r.report.from.flatMap { store.title(of: $0) == nil ? nil : $0 }
      ReportSheet(report: r.report, onOpen: to.map { id in { report = nil; if store.visit(id) { talk.current = id } } })
        .modifier(OpensWhatIsNamed(session: chat.info ?? item.thread, client: client))
    }
    .sheet(item: $aside) { one in AsideView(aside: one, session: chat.info ?? item.thread, client: client) { if draft.isEmpty { draft = one.question } } }
  }

  private func asked(_ first: Ask) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(first.isQuestion ? "질문이 있습니다" : first.command == nil ? "승인이 필요합니다" : "이 명령을 실행하려고 합니다").font(Letters.heading).foregroundStyle(Theme.ink)
      AskText(ask: first, lines: 6) { ask = first }
      if !first.isQuestion, let place = store.item(chat.sessionID)?.place { Text(place.joined(separator: ", ")).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(2).truncationMode(.middle) }
      AskButtons(ask: first, client: client, settle: { await store.settle($0, $1) }, onQuestion: { ask = first })
    }
    .padding(.horizontal, Space.page).padding(.top, 10).padding(.bottom, 4)
    // Its ground comes and goes with it: the conversation is covered only where the request already is.
    .fades(.bottom)
  }

  /// One line above the field while work that was cut off lies there.
  private func lies(_ cut: Cut) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      // What the tool was doing can be long, and stands last.
      Text(cut.said()).font(Letters.label).foregroundStyle(Theme.ink).lineLimit(6).fixedSize(horizontal: false, vertical: true)
      if !cutProblem.isEmpty { Text(cutProblem).font(Letters.meta).foregroundStyle(Theme.danger) }
      HStack(spacing: 20) {
        Button(cut.action) { settle(cut: true) }.fontWeight(.semibold).foregroundStyle(Theme.ink).accessibilityIdentifier("cutGoOn")
        Button("그만두기") { settle(cut: false) }.foregroundStyle(Theme.text2).accessibilityIdentifier("cutLeave")
      }
      .font(Letters.label).buttonStyle(.plain).disabled(settlingCut).frame(minHeight: 40)
    }
    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Space.page).padding(.top, 10)
    .fades(.bottom)
    // It belongs to this line, and goes with it.
    .onChange(of: cut) { _, _ in cutProblem = "" }
    .onDisappear { cutProblem = "" }
  }

  private var wentBack: some View {
    HStack(spacing: 16) {
      Text("대화를 되돌렸습니다.").foregroundStyle(Theme.text2)
      Button("되돌리기 취소") {
        puttingBack = true
        Task {
          problem = await chat.undoRewind() ?? ""
          if problem.isEmpty, draft == restored { draft = written }
          puttingBack = false
        }
      }
      .fontWeight(.semibold).foregroundStyle(Theme.ink).disabled(puttingBack).frame(minHeight: 40).accessibilityIdentifier("undoRewind")
      Spacer(minLength: 0)
    }
    .font(Letters.label).buttonStyle(.plain).padding(.horizontal, Space.page).padding(.top, 6)
    .fades(.bottom)
  }

  private func goBack(to turn: String) {
    let words = chat.text(ofTurn: turn)
    Task {
      if let why = await chat.rewind(to: turn) { return problem = why }
      problem = ""
      // What was being written is not lost.
      written = draft
      draft = draft.isEmpty ? words : words + "\n\n" + draft
      restored = draft
    }
  }

  private func settle(cut goOn: Bool) {
    settlingCut = true
    cutProblem = ""
    Task { cutProblem = await chat.settleCut(goOn: goOn) ?? ""; settlingCut = false }
  }

  private var draftKey: String { "draft-\(chat.sessionID)" }

  /// A message closes what was asked: the server tells the agent that the user said something else instead.
  private var hint: String {
    guard let first = chat.asks.first else { 
      guard chat.running || chat.sending else { return "메시지" }
      return switch chat.busyMode {
      case .queue: "이 일이 끝나면 전할 말"
      case .interrupt: "하던 일을 멈추고 할 말"
      default: "하는 일에 덧붙일 말"
      }
    }
    return first.isQuestion ? "고르는 대신 할 말" : "허용하지 않고 할 말"
  }

  private var behind: some View {
    Text("연결이 끊겨 다시 잇는 중입니다.\(chat.lastAnswerAt.map { " \($0.formatted(date: .omitted, time: .shortened))까지 받았습니다." } ?? "")")
      .font(Letters.meta).foregroundStyle(Theme.text2)
      .frame(maxWidth: .infinity).padding(.vertical, 6)
      .fades(.top)
      .accessibilityIdentifier("behind")
  }

  @ViewBuilder private var empty: some View {
    if chat.phase == .loading { ProgressView() }
    if case .failed(let why) = chat.phase {
      VStack(spacing: 12) { Text(why).foregroundStyle(Theme.text2); Button("다시 연결") { chat.open() } }
    }
    if chat.isEmpty { Text("맡길 일을 적어 주세요.").foregroundStyle(Theme.text2).allowsHitTesting(false) }
  }

  /// The one thing said while something comes in below and the user reads above.
  private var downButton: some View {
    Button { place.toEnd(true) } label: {
      HStack(spacing: 6) {
        if place.fresh { Text("아래에 새 글").font(.subheadline.weight(.medium)) }
        Image(systemName: "arrow.down").font(.system(size: 15, weight: .semibold))
      }
      .foregroundStyle(Theme.ink).padding(.horizontal, place.fresh ? 14 : 0).frame(minWidth: 40, minHeight: 40)
      .background { Raised(radius: 20) }
      .contentShape(.rect.inset(by: -4))
    }
    .buttonStyle(.plain)
    .padding(.bottom, 12).accessibilityLabel(place.fresh ? "아래에 새 글" : "맨 아래로").accessibilityIdentifier("toEnd")
  }

  private var actions: ChatActions {
    ChatActions(
      copy: { UIPasteboard.general.string = chat.text(ofTurn: $0) }, retry: { chat.retry($0) }, discard: { chat.discard($0) },
      showTools: { tools = ToolsOf(id: $0) }, unfold: { place.unfolding = ("\($0)#tools", .now + 2); chat.unfold($0) },
      again: { chat.send(chat.text(ofTurn: $0), pictures: []); place.toEnd(true) }, showReport: { report = ReportOf(report: $0) },
      showPicture: { picture = $0 }, pickText: { reading = CodeOf(title: "골라서 복사", text: chat.text(ofTurn: $0), mono: false) },
      showCode: { reading = $0 }, openFile: { file = FileOf(id: $0) },
      askAgain: { chat.send(ChatRows.askAgain($0), pictures: []); place.toEnd(true) },
      settleQueued: { id, send in Task { problem = await chat.settleQueued(id, send: send) ?? "" } },
      openSession: { if store.visit($0) { talk.current = $0 } },
      showSent: { report = ReportOf(report: ChildReport(title: $0.line, status: "", more: 0, body: $0.text, from: $0.from)) },
      rewind: { id in if let count = chat.howMany(from: id) { back = Back(id: id, count: count) } },
      actOnCard: { card, what in Task { problem = await chat.act(on: card, what) ?? "" }; if what.type == "trigger" { place.toEnd(true) } })
  }

  private func stop() { Task { problem = await chat.stop() ?? "" } }

  /// The words of the field, asked beside the work. As on the Mac also written with "/btw" before them.
  private func askAside(_ words: String) {
    guard photos.isEmpty else { return problem = "곁가지 질문에는 사진이나 파일을 붙일 수 없습니다." }
    let question = words.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !question.isEmpty else { return problem = "/btw 뒤에 물어볼 말을 적어 주세요." }
    problem = ""
    aside = Aside(question: question)
    draft = ""
  }

  private func send() {
    if let btw = draft.trimmingCharacters(in: .whitespacesAndNewlines).firstMatch(of: /^\/btw(\s+|$)/) { return askAside(String(draft.trimmingCharacters(in: .whitespacesAndNewlines)[btw.range.upperBound...])) }
    problem = ""
    place.launch = place.field
    place.follows = true
    // Spoken to, it is no longer put away: a message that waits would not be delivered there, and nobody would hear of a request.
    if item.thread.archived, store.item(item.id)?.thread.archived ?? true { Task { try? await client.archive(item.id, false); await store.load() } }
    chat.send(draft, pictures: photos.map { Enclosed(data: $0.data, name: $0.name) })
    draft = ""
    photos = []
    sent += 1
  }
}

/// A view of its own, so that a piece of an answer does not evaluate the whole screen. While the drawer is pulled, the
/// screen is told its place again for every point of the way: only other margins are a reason to go through the rows.
private struct Rows: View, Equatable {
  let chat: ChatStore
  let client: BridgeClient
  let place: ListPlace
  let covered: EdgeInsets
  let actions: ChatActions

  // What the actions do is the same for the same conversation.
  nonisolated static func == (a: Rows, b: Rows) -> Bool { a.chat === b.chat && a.client === b.client && a.place === b.place && a.covered == b.covered }

  var body: some View {
    MessageList(settled: chat.settled, tail: chat.tail, client: client, actions: actions, place: place, covered: covered) {
      if chat.phase == .ready, chat.hasOlder, !chat.loadingOlder { Task { await chat.loadOlder() } }
    }
  }
}

struct PictureOf: Identifiable {
  let path: String
  let label: String
  let preview: UIImage?
  var id: String { path }
}

struct ToolsSheet: View {
  let turnID: String
  let sessionID: String
  let client: BridgeClient
  @Environment(\.dismiss) private var dismiss
  @State private var tools: [ToolEvent] = []
  @State private var thinking = ""
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      List {
        if !problem.isEmpty { Text(problem).foregroundStyle(Theme.danger).listRowBackground(Theme.paper) }
        ForEach(tools) { t in
          Text(t.summary).font(Letters.code).foregroundStyle(t.status == "error" ? Theme.danger : Theme.ink)
            .textSelection(.enabled).listRowBackground(Theme.paper).listRowSeparatorTint(Theme.line)
        }
        if !thinking.isEmpty { Section("생각") { Text(thinking).font(Letters.label).foregroundStyle(Theme.text2).listRowBackground(Theme.paper) } }
      }
      .listStyle(.plain).scrollContentBackground(.hidden).background(Theme.paper)
      .overlay { if tools.isEmpty, problem.isEmpty { ProgressView() } }
      .navigationTitle("한 일").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
    .task {
      do {
        let rest = try await client.rest(of: turnID, in: sessionID).turn
        thinking = rest.thinking
        tools = (try? JSONDecoder().decode([ToolEvent].self, from: Data(rest.toolEvents.utf8))) ?? []
      } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }
}

struct ReportSheet: View {
  let report: ChildReport
  /// Nil when that session is not there any more.
  var onOpen: (() -> Void)?
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 12) { ForEach(Array(Markdown.blocks(report.body).enumerated()), id: \.offset) { _, b in MDBlockView(block: b) } }
          .padding(Theme.side)
      }
      .background(Theme.paper).foregroundStyle(Theme.ink)
      .navigationTitle(report.title).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } }
        if let onOpen { ToolbarItem(placement: .topBarTrailing) { Button("세션 열기", action: onOpen) } }
      }
    }
  }
}
