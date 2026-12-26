import SwiftUI

/// What stands beside the conversation of a bot on the Mac: what waits for the user, the work it handed on, its
/// schedules and its other conversations.
struct BotView: View {
  let bot: Bot
  let onOpen: (String) -> Void
  let onAsk: (String) -> Void
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var found: BotDetail?
  @State private var problem = ""
  @State private var busy = false
  /// Shut meanwhile: what comes late leads nowhere.
  @State private var shut = false
  @State private var reading = 0

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 6) {
          if let found, let client = store.client {
            if !found.needs.isEmpty || !found.proposals.isEmpty {
              head("내 확인을 기다림")
              ForEach(found.needs) { need($0) }
              if !found.proposals.isEmpty { Text("봇이 다른 글을 읽은 대화에서 적으려는 내용입니다. 그 글이 시킨 것일 수 있으니 읽어 보고 저장하세요.").font(Letters.meta).foregroundStyle(Theme.text2) }
              ForEach(found.proposals) { proposal($0) }
            }
            if !found.tasks.isEmpty {
              head("맡긴 일")
              ForEach(found.tasks) { task in line(task.title, [task.projectName, task.said].filter { !$0.isEmpty }.joined(separator: ", "), waits: task.state == "waiting") { act { _ in try await go(task.threadId) } } }
            }
            if let recent = now.recent, !recent.isEmpty {
              head("최근 결과")
              ForEach(recent) { result($0) }
            }
            head("예약")
            if let next = now.next, let at = ServerDate.parse(next.at) { Text("다음: \(Say.day(at)) \(at.formatted(date: .omitted, time: .shortened)), \(next.name)").font(Letters.label).foregroundStyle(Theme.text2).accessibilityIdentifier("next") }
            if found.schedules.isEmpty { Text("정해진 때에 스스로 할 일이 없습니다.").font(Letters.label).foregroundStyle(Theme.text2) }
            ForEach(found.schedules) { one in ScheduleRow(schedule: one, client: client) { await load() } }
            head("대화")
            ForEach(found.conversations) { talk in
              line(talk.title.isEmpty ? talk.firstMessage.isEmpty ? "새 대화" : talk.firstMessage : talk.title, [talk.current ? "지금 쓰는 대화" : nil, ServerDate.parse(talk.updatedAt).map { Say.ago($0) }].compactMap(\.self).joined(separator: ", ")) { act { _ in try await go(talk.threadId) } }
            }
            Button("새 대화 시작") { act { try await go(try await $0.newTalk(with: bot.id)) } }.font(Letters.link).foregroundStyle(Theme.ink).frame(minHeight: 44)
            if let kept = found.bot, kept.provider == "claude" {
              head("권한 방식")
              Menu {
                Picker("권한 방식", selection: Binding(get: { kept.permMode }, set: { if let to = $0, to != kept.permMode { change(to) } })) {
                  ForEach(PermMode.allCases.reversed(), id: \.self) { Text($0.said).tag(Optional($0)) }
                }
              } label: {
                HStack(spacing: 6) { Text(kept.permMode?.said ?? "모르는 방식").multilineTextAlignment(.leading); Image(systemName: "chevron.up.chevron.down").imageScale(.small).foregroundStyle(Theme.text3) }
                  .font(Letters.answer).foregroundStyle(Theme.ink).frame(minHeight: 44).contentShape(.rect)
              }
              .accessibilityIdentifier("botPerm")
              Text("지금 쓰는 대화와 새 대화부터 적용됩니다. 묻는 방식이면 예약이 승인을 기다리며 멈출 수 있습니다.").font(Letters.meta).foregroundStyle(Theme.text3)
            }
            if let role = found.role, !role.isEmpty { head("역할"); Text(role).font(Letters.label).foregroundStyle(Theme.text2).textSelection(.enabled) }
          }
        }
        .buttonStyle(.plain).disabled(busy)
        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Theme.side).padding(.bottom, 30)
      }
      .background(Theme.paper)
      .refreshable { _ = await load() }
      .overlay { if found == nil { if problem.isEmpty { ProgressView() } else { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) } } }
      .alert(problem, isPresented: Binding(get: { found != nil && !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
      .navigationTitle(bot.name).navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
    .task { _ = await load() }
    .onDisappear { shut = true }
  }

  /// The request itself has to be there: otherwise another one would come up in its place.
  private func ask(_ id: String) {
    act { _ in
      await store.load()
      guard store.waiting.contains(where: { $0.pendingPermissions.contains { $0.id == id } }) else { throw BridgeError.refused(store.problem ?? ChatStore.ended) }
      guard !shut else { return }
      onAsk(id)
      dismiss()
    }
  }

  /// As the list has it at this moment.
  private var now: Bot { store.bots.first { $0.id == bot.id } ?? bot }

  private func result(_ one: Bot.Result) -> some View {
    let failed = one.result == "failed"
    return Button { if let id = one.threadId { act { _ in try await go(id) } } } label: {
      VStack(alignment: .leading, spacing: 3) {
        Text([one.name, ServerDate.parse(one.at).map { Say.ago($0) }, failed ? "실패" : nil].compactMap(\.self).joined(separator: ", ")).font(Letters.meta).foregroundStyle(failed ? Theme.danger : Theme.text3)
        Text(Say.plain(one.text)).font(Letters.label).foregroundStyle(Theme.ink).lineLimit(4).multilineTextAlignment(.leading)
      }
      .padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
    }
    .disabled(one.threadId == nil).accessibilityHint(one.threadId == nil ? "" : "그 대화를 엽니다").accessibilityIdentifier("result")
  }

  private func head(_ text: String) -> some View { Text(text).font(Letters.meta).foregroundStyle(Theme.text3).padding(.top, 18).accessibilityAddTraits(.isHeader) }

  private func line(_ title: String, _ under: String, waits: Bool = false, _ action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack {
        VStack(alignment: .leading, spacing: 3) {
          Text(title).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(2).multilineTextAlignment(.leading)
          if !under.isEmpty { Text(under).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1) }
        }
        Spacer(minLength: 0)
        if waits { StateMark(.waits) }
      }
      .frame(minHeight: 48).contentShape(.rect)
    }
  }

  @ViewBuilder private func need(_ need: BotDetail.Need) -> some View {
    switch need.kind {
    case "permission", "question":
      line(need.title, [need.threadTitle, need.kind == "question" ? "질문" : "승인"].joined(separator: ", "), waits: true) { ask(need.request?.id ?? need.id) }
    case "flag":
      VStack(alignment: .leading, spacing: 0) {
        line(need.title, need.threadTitle) { act { _ in try await go(need.threadId) } }
        Button("확인함") { act { try await $0.dropFlag(need.id, of: need.threadId); _ = await load(); await store.load() } }.buttonStyle(Tall()).font(Letters.link).foregroundStyle(Theme.ink).accessibilityLabel("확인함: \(need.title)")
      }
    default: line(need.title, need.threadTitle) { act { _ in try await go(need.threadId) } }
    }
  }

  private func proposal(_ one: BotDetail.Proposal) -> some View {
    let changes = one.changes
    return VStack(alignment: .leading, spacing: 4) {
      Text(one.title).font(Letters.answer)
      if let note = one.note, !note.isEmpty { Text(note).font(Letters.meta).foregroundStyle(Theme.text3) }
      if let error = one.error { Text(error).font(Letters.meta).foregroundStyle(Theme.danger) }
      ForEach(Array(changes.gone.enumerated()), id: \.offset) { _, text in Text("- \(text)").foregroundStyle(Theme.text2).frame(maxWidth: .infinity, alignment: .leading).background(Theme.gone) }
      ForEach(Array(changes.added.enumerated()), id: \.offset) { _, text in Text("+ \(text)").frame(maxWidth: .infinity, alignment: .leading).background(Theme.added) }
      HStack(spacing: 20) {
        if one.error == nil { Button("저장") { settle(one, "save") }.fontWeight(.semibold).accessibilityLabel("저장: \(one.title)") }
        Button("버리기") { settle(one, "discard") }.foregroundStyle(Theme.text2).accessibilityLabel("버리기: \(one.title)")
      }
      .buttonStyle(Tall())
    }
    .font(Letters.label).foregroundStyle(Theme.ink)
  }

  /// Judged by what the Mac has at this moment, and further only after the look at the phone.
  private func change(_ mode: PermMode) {
    act { client in
      let now = try await client.bot(bot.id).bot?.permMode
      if mode.goesFurther(than: now) {
        switch await OwnerCheck.confirm(mode, for: .bot(bot.id), named: bot.name) {
        case .confirmed(let proof): try await client.widen(proof)
        case .cancelled: return
        case .unavailable(let why): throw BridgeError.refused(why)
        }
      } else { try await client.narrow(bot: bot.id, from: now, to: mode) }
      _ = await load()
    }
  }

  private func settle(_ one: BotDetail.Proposal, _ how: String) { act { client in
      // Settled on the Mac meanwhile, it goes from the page also when this fails.
      do { try await client.settle(proposal: one.id, of: bot.id, how) } catch { _ = await load(); throw error }
      _ = await load()
      await store.load()
    } }

  private func act(_ what: @escaping @MainActor (BridgeClient) async throws -> Void) {
    guard !busy, let client = store.client else { return }
    busy = true
    Task {
      do { try await what(client) } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      busy = false
    }
  }

  private func go(_ id: String) async throws {
    if store.item(id) == nil { await store.load() }
    guard store.item(id) != nil else { throw BridgeError.refused(store.problem ?? "이 세션을 목록에서 찾지 못했습니다.") }
    guard !shut else { return }
    dismiss()
    onOpen(id)
  }

  private func load() async -> Bool {
    guard let client = store.client else { return false }
    reading += 1
    let mine = reading
    do {
      // What comes next and what came of it stands in the list.
      async let list: Void = store.load()
      let now = try await client.bot(bot.id)
      await list
      if mine == reading { problem = ""; found = now }
      return true
    } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    return false
  }
}
