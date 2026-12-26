import SwiftUI

/// Everything that waits for an answer, one after the other: what led to it, where it would run, and the buttons. After
/// an answer the next one comes by itself.
struct WaitingSheet: View {
  /// Only what this session asks, when it was opened from its own conversation.
  var only: String?
  let first: String
  var onOpen: ((String) -> Void)?
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var at = ""
  /// Answered here or elsewhere since this was opened, so that the count goes on instead of starting anew.
  @State private var done = 0
  @State private var known: Set<String> = []
  @State private var looked = false

  private struct Page: Identifiable, Equatable { let item: BoardItem; let ask: Ask; var id: String { ask.id } }
  private var pages: [Page] {
    store.waiting.filter { only == nil || $0.id == only }.flatMap { item in item.pendingPermissions.map { Page(item: item, ask: $0) } }
      .sorted { $0.ask.createdAt < $1.ask.createdAt }
  }

  var body: some View {
    let pages = pages
    let lacks = !looked && !pages.contains { $0.id == first }
    VStack(spacing: 0) {
      HStack {
        Text(title(pages)).font(Letters.heading).foregroundStyle(Theme.ink).accessibilityAddTraits(.isHeader).accessibilityIdentifier("waitingTitle")
        Spacer()
        Button("닫기") { dismiss() }.foregroundStyle(Theme.text2).frame(minWidth: 44, minHeight: 44)
      }
      .padding(.horizontal, Theme.side).padding(.top, 14)
      TabView(selection: $at) {
        ForEach(pages) { page in
          if let client = store.client { AskPage(item: page.item, ask: page.ask, client: client, shown: at == page.id, onOpen: onOpen.map { open in { dismiss(); open(page.item.id) } }).tag(page.id) }
        }
      }
      .tabViewStyle(.page(indexDisplayMode: .never))
      // Not another request in the place of the one that was touched.
      .opacity(lacks ? 0 : 1).allowsHitTesting(!lacks)
    }
    .background(Theme.paper)
    .presentationDetents([.fraction(0.72), .large]).presentationDragIndicator(.visible)
    .overlay { if pages.isEmpty || lacks { ProgressView() } }
    .onAppear { at = first; known = Set(pages.map(\.id)) }
    .task {
      // Opened from the conversation, which hears of a request before the list does.
      if !self.pages.contains(where: { $0.id == first }) { await store.load() }
      looked = true
      let left = self.pages
      if left.isEmpty { dismiss() } else if !left.contains(where: { $0.id == at }) { at = left[0].id }
    }
    .onChange(of: pages.map(\.id)) { old, ids in
      done += known.subtracting(ids).count
      known = Set(ids)
      if ids.isEmpty { return dismiss() }
      guard !ids.contains(at) else { return }
      // The one behind it; from the last one back to the first that is left.
      let place = old.firstIndex(of: at) ?? 0
      withAnimation { at = old[place...].first(where: ids.contains) ?? ids[0] }
    }
  }

  private func title(_ pages: [Page]) -> String {
    let all = done + pages.count
    return all > 1 ? "내 답을 기다림 \(done + (pages.firstIndex { $0.id == at } ?? 0) + 1)/\(all)" : "내 답을 기다림"
  }
}

/// One request with what is needed to decide it.
private struct AskPage: View {
  let item: BoardItem
  let ask: Ask
  let client: BridgeClient
  /// The pages beside it are made as well, before anyone sees them.
  let shown: Bool
  let onOpen: (() -> Void)?
  @Environment(BridgeStore.self) private var store
  @State private var answers = QuestionAnswers()
  @State private var problem = ""
  @State private var busy = false
  /// A second tap meant for the request before must not decide this one.
  @State private var ready = false
  /// Who gave the work. The list does not tell, and until it is known it is not said to be the user.
  @State private var giver = Giver.unknown
  private enum Giver: Equatable { case unknown, user, session(String?) }
  private var given: String {
    switch giver {
    case .unknown: "받은 일"
    case .user: "맡긴 일"
    case .session(let id): "\(id.flatMap(store.title) ?? "다른 세션")에서 맡긴 일"
    }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(item.thread.title).font(Letters.title)
            Spacer(minLength: 0)
            if let onOpen { Button("대화 보기", action: onOpen).font(Letters.link).foregroundStyle(Theme.accent).frame(minHeight: 32) }
          }
          Text([item.project?.name ?? "", ServerDate.parse(ask.createdAt).map { Say.ago($0) } ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")).font(Letters.label).foregroundStyle(Theme.text3)
        }
        if ask.isQuestion { questions } else {
          part(ask.command == nil ? "하려는 일" : "실행하려는 명령") {
            AskText(ask: ask)
            if !ask.besides.isEmpty { Text(ask.besides).font(Letters.label).foregroundStyle(Theme.text2).textSelection(.enabled) }
          }
          if let place = item.place { part("실행할 곳") { Text(place.joined(separator: "\n")).font(Letters.command).accessibilityIdentifier("place") } }
        }
        if let asked = item.lastPrompt.map(Sent.bare), !asked.isEmpty { part(given) { Text(asked).lineSpacing(4).lineLimit(8) } }
        if let last = item.lastTurn, last.role != "user", !last.snippet.isEmpty { part("하던 말") { Text(Say.plain(last.snippet)).lineSpacing(4).foregroundStyle(Theme.text2) } }
      }
      .foregroundStyle(Theme.ink)
      .frame(maxWidth: .infinity, alignment: .leading).padding(Theme.side)
    }
    .scrollDismissesKeyboard(.interactively)
    .task {
      guard giver == .unknown, let turns = try? await client.session(item.id).turns else { return }
      guard let asked = turns.last(where: { $0.role == "user" && !ChatRows.notTyped.contains($0.sourceKind ?? "") }) else { return }
      guard case .sent(let sent)? = ChatRows.rows(of: asked).first?.kind else { return giver = .user }
      giver = .session(sent.from)
      if let id = sent.from, store.title(of: id) == nil { store.meetStrangers() }
    }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(spacing: 8) {
        if !problem.isEmpty { Text(problem).font(Letters.label).foregroundStyle(Theme.danger).frame(maxWidth: .infinity, alignment: .leading) }
        if ask.isQuestion {
          Button("답 보내기", action: reply).buttonStyle(BlockButton(filled: true)).disabled(busy || !answers.complete(for: ask.questions ?? []))
        } else {
          AskButtons(ask: ask, client: client, settle: { await store.settle($0, $1) })
        }
      }
      .disabled(!ready)
      .padding(.horizontal, Theme.side).padding(.vertical, 10).fades(.bottom)
    }
    .task(id: shown) {
      ready = false
      guard shown, (try? await Task.sleep(for: .milliseconds(600))) != nil else { return }
      ready = true
    }
  }

  private func reply() {
    guard !busy else { return }
    busy = true
    problem = ""
    Task {
      let failed = await store.settle(ask) { [client, ask, answers] in try await client.reply(ask, answers) }
      busy = false
      problem = failed ?? ""
    }
  }

  private func part(_ name: String, @ViewBuilder _ content: () -> some View) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(name).font(Letters.meta).foregroundStyle(Theme.text3).accessibilityAddTraits(.isHeader)
      content()
    }
  }

  private var questions: some View {
    ForEach(ask.questions ?? []) { q in
      VStack(alignment: .leading, spacing: 0) {
        Text(q.question).font(Letters.title).padding(.bottom, 8)
        ForEach(q.options) { choice in
          let on = answers.byQuestion[q.id]?.selected.contains(choice.value) ?? false
          Button { toggle(q, choice.value) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
              VStack(alignment: .leading, spacing: 2) {
                Text(choice.label)
                if let d = choice.description, !d.isEmpty { Text(d).font(Letters.label).foregroundStyle(Theme.text2) }
              }
              Spacer(minLength: 0)
              // Seen as something to choose before anything is chosen; a square where more than one can be.
              Image(systemName: on ? (q.multiSelect ? "checkmark.square.fill" : "checkmark.circle.fill") : q.multiSelect ? "square" : "circle").foregroundStyle(on ? Theme.accent : Theme.text3)
            }
            .multilineTextAlignment(.leading).padding(.vertical, 12).contentShape(.rect)
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(on ? .isSelected : [])
          Rectangle().fill(Theme.line).frame(height: 1)
        }
        if q.allowOther ?? true {
          TextField("직접 쓰기", text: Binding(get: { answers.byQuestion[q.id]?.other ?? "" }, set: { answers.byQuestion[q.id, default: .init()].other = $0 }), prompt: Text("직접 쓰기").foregroundStyle(Theme.text3), axis: .vertical)
            .accessibilityIdentifier("ownAnswer").padding(.vertical, 12)
        }
      }
    }
  }

  private func toggle(_ q: Ask.Question, _ value: String) {
    var one = answers.byQuestion[q.id] ?? .init()
    if one.selected.contains(value) { one.selected.removeAll { $0 == value } } else { one.selected = q.multiSelect ? one.selected + [value] : [value] }
    answers.byQuestion[q.id] = one
  }
}
