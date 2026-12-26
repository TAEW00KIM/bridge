import SwiftUI

/// What the page and the drawer share.
@MainActor @Observable final class Talk {
  /// The session on the page, also after the app was ended.
  var current = UserDefaults.standard.string(forKey: "lastSession") ?? "" {
    didSet {
      guard current != oldValue else { return }
      UserDefaults.standard.set(current, forKey: "lastSession")
      Common.lastSession = current
    }
  }
  // For the share sheet, also when the session stays the one it was.
  init() { Common.lastSession = current }
  /// What waits elsewhere, answered without leaving this conversation.
  var waiting: WaitingAt?
  struct WaitingAt: Identifiable { let id: String }
  @ObservationIgnored let drawer = DrawerHandle()

  func pick(_ id: String) {
    current = id
    drawer.close()
  }
}

/// The conversation is the app: it opens where the user left it, and the sessions lie in a drawer at its side.
struct TalkView: View {
  @Environment(BridgeStore.self) private var store
  @State private var talk = Talk()

  var body: some View {
    DrawerSpace(handle: talk.drawer) {
      PageView().environment(talk).environment(store).tint(Theme.ink)
    } drawer: {
      DrawerView().environment(talk).environment(store).tint(Theme.ink)
    }
    .ignoresSafeArea()
    .sheet(item: $talk.waiting) { WaitingSheet(first: $0.id) { talk.pick($0) } }
    .onAppear { [store] in Push.shared.seen = { store.opened } }
    .onAppear { talk.drawer.onOpen = { [store] in
        store.refreshSoon(0)
        // The usual model may have been changed on the Mac: the menu for a new session names it.
        Task { await store.loadModels(anew: true) }
      } }
    .onChange(of: store.loaded, initial: true) { _, _ in follow(); choose() }
    .onChange(of: Push.shared.touched) { _, _ in follow() }
    // Also when the one that is open was put away, here or on the Mac.
    .onChange(of: store.item(talk.current) == nil) { _, _ in choose() }
  }

  /// To the session of the notification that was touched, or to the list when there is none.
  private func follow() {
    guard store.loaded, let touched = Push.shared.touched else { return }
    talk.waiting = nil
    func go() {
      if let id = touched.session, store.item(id) != nil { talk.pick(id) } else { talk.drawer.open() }
      if Push.shared.touched == touched { Push.shared.touched = nil }
    }
    guard let id = touched.session, store.item(id) == nil else { return go() }
    Task { await store.load(); go() }
  }

  /// The first time, and when the last one is gone: who waits comes first.
  private func choose() {
    guard store.loaded else { return }
    #if DEBUG
      if let name = UserDefaults.standard.string(forKey: "trySession"), let item = store.items.first(where: { $0.thread.title == name }) { talk.current = item.id }
      if UserDefaults.standard.bool(forKey: "tryDrawer") { talk.drawer.open() }
      if UserDefaults.standard.bool(forKey: "tryWaiting") { talk.waiting = store.waiting.first?.pendingPermissions.first.map { Talk.WaitingAt(id: $0.id) } }
    #endif
    if store.item(talk.current) == nil { talk.current = store.waiting.first?.id ?? store.items.first?.id ?? "" }
  }
}

private struct PageView: View {
  @Environment(BridgeStore.self) private var store
  @Environment(Talk.self) private var talk
  @ScaledMetric(relativeTo: .body) private var mark = 19.0
  @State private var does: SessionMenu.Does?

  var body: some View {
    page.modifier(SessionMenu.Doing(does: $does))
  }

  @ViewBuilder private var page: some View {
    // While a touched notification leads elsewhere, the page before it is not opened: opening counts as read.
    if Push.shared.touched == nil, let item = store.item(talk.current), let chat = store.chat(talk.current), let client = store.client {
      ChatView(chat: chat, client: client, item: item)
      .id(talk.current)
      .safeAreaInset(edge: .top, spacing: 0) { header(item) }
    } else {
      VStack(alignment: .leading, spacing: 0) {
        header(nil)
        if let problem = store.problem { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) }
        Spacer()
        if store.problem == nil, !store.loaded { ProgressView().frame(maxWidth: .infinity) }
        if store.loaded, store.items.isEmpty { Text("왼쪽 위 단추를 누르고 폴더 옆의 +로 세션을 시작합니다.").foregroundStyle(Theme.text2).multilineTextAlignment(.center).padding(.horizontal, Theme.side).frame(maxWidth: .infinity) }
        Spacer()
      }
      .background(Theme.paper.ignoresSafeArea())
    }
  }

  /// All of them, so that a command does not wait behind the word for a question.
  private static func kinds(_ items: [BoardItem]) -> String {
    let asks = items.flatMap(\.pendingPermissions)
    return [asks.contains { !$0.isQuestion } ? "승인" : nil, asks.contains(where: \.isQuestion) ? "질문" : nil].compactMap(\.self).joined(separator: "과 ")
  }

  private func header(_ item: BoardItem?) -> some View {
    let others = store.waiting.filter { $0.id != talk.current }
    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        Button { talk.drawer.open() } label: {
          Image(systemName: "line.3.horizontal").font(.system(size: min(mark, 28))).foregroundStyle(Theme.ink).frame(width: 44, height: 44).contentShape(.rect)
        }
        .accessibilityLabel(others.isEmpty ? "세션" : "세션, \(others.count)개가 내 답을 기다림").accessibilityIdentifier("drawer")
        if let item {
          Menu { SessionMenu(item: item, does: $does) } label: {
            VStack(alignment: .leading, spacing: 1) {
              Text(item.thread.title).font(Letters.link).foregroundStyle(Theme.ink).lineLimit(1)
              Text(store.compacting.contains(item.id) ? "문맥을 줄이는 중" : item.project?.name ?? "").font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1)
            }
            .multilineTextAlignment(.leading).frame(minHeight: 44).contentShape(.rect)
            .accessibilityElement(children: .combine)
          }
          .buttonStyle(.plain).accessibilityHint("이 대화로 할 수 있는 일").accessibilityAddTraits(.isHeader).accessibilityIdentifier("title")
        }
        Spacer(minLength: 8)
      }
      .padding(.horizontal, 6)
      // Another session that waits is named here: with the drawer closed nothing else would tell.
      if let first = others.first {
        Button { talk.waiting = first.pendingPermissions.first.map { Talk.WaitingAt(id: $0.id) } } label: {
          HStack(spacing: 8) {
            StateMark(.waits)
            Text(others.count == 1 ? "\(first.thread.title)" : "\(first.thread.title) 외 \(others.count - 1)개").lineLimit(1)
            Text(Self.kinds(others)).foregroundStyle(Theme.text2).layoutPriority(1)
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(Theme.text3)
          }
          .font(Letters.label).foregroundStyle(Theme.ink).padding(.horizontal, Theme.side).frame(minHeight: 40).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityIdentifier("otherWaits")
      }
    }
    .fades(.top)
  }
}
