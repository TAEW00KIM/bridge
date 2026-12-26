import SwiftUI

/// What can be done with the conversation on the screen, behind its title.
struct SessionMenu: View {
  enum Does: Equatable { case rename(BoardItem), changes(SessionInfo), files(SessionInfo), compact(SessionInfo), forget(SessionInfo), delete(SessionInfo), deleteAnyway(SessionInfo, String), failed(String) }
  let item: BoardItem
  @Binding var does: Does?
  @Environment(BridgeStore.self) private var store

  var body: some View {
    let session = item.thread
    Button("변경 내용", systemImage: "plusminus") { does = .changes(session) }
    Button("파일", systemImage: "doc.text.magnifyingglass") { does = .files(session) }
    Button("이름 바꾸기", systemImage: "pencil") { does = .rename(item) }
    if session.archived {
      Button("보관함에서 되돌리기", systemImage: "arrow.uturn.backward") { change { try await $0.archive(session.id, false) } }
    } else {
      Button(session.pinned ? "고정 풀기" : "고정", systemImage: session.pinned ? "pin.slash" : "pin") { change { try await $0.pin(session.id, !session.pinned) } }
      // Where the Mac would refuse it, it is not offered.
      if !session.running, session.spoken, session.provider != "codex", !store.compacting.contains(session.id) { Button("문맥 줄이기", systemImage: "arrow.down.right.and.arrow.up.left") { does = .compact(session) } }
      if !session.running, session.spoken || item.lastTurn != nil, !store.compacting.contains(session.id) { Button("문맥 비우기", systemImage: "eraser") { does = .forget(session) } }
      if session.provider == "claude" {
        Picker("권한 방식", systemImage: "hand.raised", selection: Binding(get: { session.permMode }, set: { if let to = $0, to != session.permMode { change(session.id, to: to) } })) {
          ForEach(PermMode.allCases.reversed(), id: \.self) { Text($0.said).tag(Optional($0)) }
        }
        .pickerStyle(.menu)
      }
      Button("보관", systemImage: "archivebox") { change { try await $0.archive(session.id) } }
    }
    Button("지우기", systemImage: "trash", role: .destructive) { does = .delete(session) }
  }

  /// Further than now only after the look at the phone, as with a request.
  private func change(_ id: String, to mode: PermMode) {
    guard let client = store.client else { return }
    Task {
      // The Mac may have held it back a moment ago: what the list says is not enough to let it go further unasked.
      let session: SessionInfo
      do { session = try await client.now(id) } catch { return await Self.tell((error as? BridgeError)?.text ?? BridgeError.unreachable.text, $does) }
      guard mode.goesFurther(than: session.permMode) else { return change { try await $0.narrow(session, to: mode) } }
      switch await OwnerCheck.confirm(mode, for: .session(session.id), named: session.title) {
      case .confirmed(let proof): change { try await $0.widen(proof) }
      case .cancelled: break
      case .unavailable(let why): await Self.tell(why, $does)
      }
    }
  }

  private func change(_ what: @escaping @Sendable (BridgeClient) async throws -> Void) {
    guard let client = store.client else { return }
    Task {
      var said: String?
      do { try await what(client) } catch { said = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      await store.load()
      if let said { await Self.tell(said, $does) }
    }
  }

  /// Not in the place of something the user is looking at.
  @MainActor static func tell(_ why: String, _ does: Binding<Does?>) async {
    // The question before it is still on its way out.
    await quiet(does)
    does.wrappedValue = .failed(why)
  }
  @MainActor static func quiet(_ does: Binding<Does?>) async {
    var still = 0
    while still < 2 {
      try? await Task.sleep(for: .seconds(0.3))
      still = does.wrappedValue == nil ? still + 1 : 0
    }
  }

  /// The questions and pages that follow. On the page itself: a menu is gone when they come.
  struct Doing: ViewModifier {
    @Binding var does: Does?
    @Environment(BridgeStore.self) private var store
    @Environment(Talk.self) private var talk
    @State private var name = ""

    private func on(_ ok: @escaping (Does) -> Bool) -> Binding<Bool> { Binding(get: { does.map(ok) ?? false }, set: { if !$0, does.map(ok) ?? false { does = nil } }) }

    func body(content: Content) -> some View {
      content
        // Put away on the Mac meanwhile: a question about another session than the one that is seen is not answered.
        .onChange(of: talk.current) { _, _ in does = nil }
        .onChange(of: does) { _, now in if case .rename(let item) = now { name = item.thread.title } }
        .alert("이름 바꾸기", isPresented: on { if case .rename = $0 { true } else { false } }, presenting: does) { what in
          TextField("세션 이름", text: $name)
          Button("취소", role: .cancel) {}
          Button("바꾸기") {
            let said = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if case .rename(let item) = what, !said.isEmpty { send { try await $0.change(item.id, ["title": said]) } }
          }
        }
        .confirmationDialog("지난 대화를 짧게 줄여 문맥을 비웁니다. 화면의 대화는 그대로 남습니다.", isPresented: on { if case .compact = $0 { true } else { false } }, titleVisibility: .visible, presenting: does) { what in
          Button("문맥 줄이기") { if case .compact(let session) = what { Task { if let why = await store.compact(session.id) { await SessionMenu.tell(why, $does) } } } }
          Button("취소", role: .cancel) {}
        }
        .confirmationDialog("에이전트가 지금까지의 대화를 잊고, 다음 메시지부터 새로 시작합니다. 화면의 대화는 그대로 남습니다.", isPresented: on { if case .forget = $0 { true } else { false } }, titleVisibility: .visible, presenting: does) { what in
          Button("문맥 비우기", role: .destructive) { if case .forget(let session) = what { send { try await $0.forget(session.id) } } }
          Button("취소", role: .cancel) {}
        }
        .alert(deleting, isPresented: on { if case .delete = $0 { true } else { false } }, presenting: does) { what in
          Button("취소", role: .cancel) {}
          Button("지우기", role: .destructive) { if case .delete(let session) = what { delete(session, anyway: false) } }
        } message: { what in
          if case .delete(let session) = what { Text("대화 기록\(session.worktree == nil ? "이" : "과 이 세션의 워크트리가") 지워지며 되돌릴 수 없습니다.\(session.running ? " 하던 일도 멈춥니다." : "")") }
        }
        .alert(anyway, isPresented: on { if case .deleteAnyway = $0 { true } else { false } }, presenting: does) { what in
          Button("취소", role: .cancel) {}
          Button("변경까지 지우기", role: .destructive) { if case .deleteAnyway(let session, _) = what { delete(session, anyway: true) } }
        } message: { what in
          if case .deleteAnyway(_, let why) = what { Text("\(why) 지우면 영영 사라집니다.") }
        }
        .alert(failure, isPresented: on { if case .failed = $0 { true } else { false } }) { Button("확인") {} }
        .sheet(isPresented: on { if case .files = $0 { true } else { false } }) { if case .files(let session) = does, let client = store.client { FindFileView(session: session, client: client) } }
        .sheet(isPresented: on { if case .changes = $0 { true } else { false } }) { if case .changes(let session) = does, let client = store.client { ChangesView(session: session, client: client) } }
    }

    private var anyway: String { if case .deleteAnyway(let session, _) = does { "그래도 \u{201C}\(session.title)\u{201D} 세션을 지울까요?" } else { "" } }
    private var deleting: String { if case .delete(let session) = does { "\u{201C}\(session.title)\u{201D} 세션을 지울까요?" } else { "" } }

    private func delete(_ session: SessionInfo, anyway: Bool) {
      guard let client = store.client else { return }
      Task {
        do {
          try await client.delete(session.id, anyway: anyway)
          await store.gone(session.id)
        } catch BridgeError.dirty(let why) where !anyway {
          // The first question is still on its way out.
          await SessionMenu.quiet($does)
          // Only over the session it is about.
          if talk.current == session.id { does = .deleteAnyway(session, why) }
        } catch { await SessionMenu.tell((error as? BridgeError)?.text ?? BridgeError.unreachable.text, $does) }
      }
    }

    private var failure: String { if case .failed(let why) = does { why } else { "" } }

    private func send(_ what: @escaping @Sendable (BridgeClient) async throws -> Void) {
      guard let client = store.client else { return }
      Task {
        var said: String?
        do { try await what(client) } catch { said = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
        await store.load()
        if let said { await SessionMenu.tell(said, $does) }
      }
    }
  }
}
