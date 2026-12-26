import SwiftUI

/// Who waits, the bots, and below them the folders of the Mac.
struct DrawerView: View {
  @Environment(BridgeStore.self) private var store
  @Environment(Talk.self) private var talk
  @State private var search = ""
  @FocusState private var searching: Bool
  /// Groups and folders that are shut. As they were left, also after the app was ended.
  @State private var shut = Set(UserDefaults.standard.stringArray(forKey: "shutFolders") ?? [])
  @State private var renamed: Renamed?
  @State private var name = ""
  @State private var problem = ""
  @State private var started = 0
  /// The folder whose next session is to work in a copy of its own.
  @State private var apart: String?
  @State private var settings = false
  @State private var leaving: SettingsView.Leaving?
  @State private var newFolder = false
  @State private var bot: Bot?
  @State private var newBot = false
  @State private var asks: String?
  @State private var opening: String?
  @State private var removed: Removed?
  @State private var unsaved: Unsaved?
  @State private var counting = false
  @State private var order: OrderView.What?
  @Environment(\.accessibilityReduceMotion) private var still

  private struct Unsaved { let project: Project; let why: String }
  private struct Removed { let project: Project; let sessions: [SessionInfo]; let schedules: Int }
  private enum Renamed { case session(BoardItem), folder(Project) }

  var body: some View {
    let q = search.trimmingCharacters(in: .whitespaces)
    let found: (BoardItem) -> Bool = { Finder.matches(q, "\($0.project?.name ?? "") \($0.thread.title)") }
    let waiting = store.waiting.filter(found)
    let bots = store.bots.filter { Finder.matches(q, $0.name) }
    let talks = store.loneTalks.filter(found)
    let groups = store.groups(finding: q)
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 2) {
        if let problem = store.problem { Text(problem).font(Letters.label).foregroundStyle(Theme.text2).padding(.horizontal, 14).padding(.bottom, 12) }
        if !waiting.isEmpty {
          label("내 답을 기다림")
          ForEach(waiting) { item in SessionRow(item: item, place: item.project?.name, chosen: item.id == talk.current, news: false, actions: actions) }
        }
        if !bots.isEmpty || !talks.isEmpty {
          HStack(spacing: 0) {
            Text("봇").font(Letters.meta).foregroundStyle(Theme.text3).padding(.horizontal, 14).frame(minHeight: 44).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            if !store.bots.isEmpty { Button { newBot = true } label: { Image(systemName: "plus").font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.text2).frame(width: 44, height: 44).contentShape(.rect) }
              .buttonStyle(.plain).accessibilityLabel("새 봇").accessibilityIdentifier("newBot") }
          }
          ForEach(bots) { bot in botRow(bot) }
          ForEach(talks) { item in SessionRow(item: item, place: item.project?.name, chosen: item.id == talk.current, news: store.isNews(item), actions: actions) }
        }
        ForEach(groups) { group in
          let open = !group.hasHead || !q.isEmpty || !shut.contains(group.id)
          if group.hasHead { head(group, open: open, fixed: !q.isEmpty) }
          if open {
            ForEach(group.folders) { folder in
              let shows = !q.isEmpty || !shut.contains(folder.id)
              self.folder(folder, open: shows, fixed: !q.isEmpty)
              if shows {
                ForEach(folder.rows) { row in
                  SessionRow(item: row.item, depth: row.depth + 1, from: row.from, chosen: row.item.id == talk.current, news: store.isNews(row.item), actions: actions)
                }
              }
            }
          }
        }
        if !q.isEmpty, groups.isEmpty, waiting.isEmpty, bots.isEmpty, talks.isEmpty { Text("찾은 세션이 없습니다.").font(Letters.label).foregroundStyle(Theme.text2).padding(.horizontal, 14).padding(.top, 20) }
      }
      .padding(.horizontal, 8).padding(.bottom, 20)
      if q.isEmpty, store.loaded {
        VStack(spacing: 0) {
          if store.bots.isEmpty { below("새 봇", "person.crop.circle.badge.plus") { newBot = true }.accessibilityIdentifier("newBot") }
          below("새 폴더", "folder.badge.plus") { newFolder = true }.accessibilityIdentifier("newFolder")
        }
        .padding(.bottom, 20)
      }
    }
    .task { await store.loadModels() }
    // A notification was touched: what it leads to must not lie behind a page of the drawer.
    .onChange(of: Push.shared.touched) { _, now in
      guard now != nil else { return }
      if !Push.shared.signingOff { settings = false }
      newFolder = false; newBot = false; bot = nil; order = nil
    }
    .sheet(item: $order) { OrderView(what: $0) }
    .sheet(isPresented: $settings, onDismiss: {
      defer { leaving = nil }
      switch leaving { case .address: store.changeAddress(); case .out: store.disconnect(); case nil: break }
    }) { SettingsView(onOpen: { settings = false; talk.pick($0) }, onLeave: { leaving = $0 }) }
    .sheet(isPresented: $newBot) { NewBotView { talk.pick($0) } }
    .sheet(isPresented: $newFolder) { NewFolderView() }
    // What it asks comes up when the page about the bot is gone.
    .sheet(item: $bot, onDismiss: { if let id = asks { asks = nil; talk.waiting = Talk.WaitingAt(id: id) } }) { BotView(bot: $0, onOpen: { talk.pick($0) }, onAsk: { asks = $0 }) }
    // As in the conversation: the bar below fades by itself, and a blur would be made anew with every step of the drawer.
    .scrollEdgeEffectHidden(true, for: .all)
    .scrollDismissesKeyboard(.immediately)
    .refreshable { await store.load() }
    // Rows go away below the clock instead of standing behind it.
    .safeAreaInset(edge: .top, spacing: 0) { Color.clear.frame(height: 1).fades(.top, 14, over: Theme.side1) }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      HStack(spacing: 8) {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass").foregroundStyle(Theme.text3)
          TextField("세션 찾기", text: $search, prompt: Text("세션 찾기").foregroundStyle(Theme.text3)).submitLabel(.search).autocorrectionDisabled().focused($searching)
          if searching { KeyboardDown() }
        }
        .padding(.leading, 14).padding(.trailing, searching ? 6 : 14).frame(minHeight: 46).background(Theme.paper, in: .rect(cornerRadius: Radius.button))
        // Always at hand, however far the list is scrolled.
        if !searching {
          Button { settings = true } label: { Image(systemName: "gearshape").font(.system(size: 18)).foregroundStyle(Theme.text2).frame(width: 46, height: 46).background(Theme.paper, in: .rect(cornerRadius: Radius.button)).contentShape(.rect) }
            .buttonStyle(.plain).accessibilityLabel("설정").accessibilityIdentifier("settings")
        }
      }
      .padding(.horizontal, 12).padding(.vertical, 8)
      .fades(.bottom, over: Theme.side1)
    }
    .background(Theme.side1.ignoresSafeArea())
    .sensoryFeedback(.impact(weight: .light), trigger: started)
    .alert(isFolder ? "폴더 이름 바꾸기" : "이름 바꾸기", isPresented: Binding(get: { renamed != nil }, set: { if !$0 { renamed = nil } }), presenting: renamed) { what in
      TextField(isFolder ? "폴더 이름" : "세션 이름", text: $name)
      Button("취소", role: .cancel) {}
      Button("바꾸기") {
        // Read when it is pressed: what the alert was made with is the old name.
        let said = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !said.isEmpty else { return }
        switch what {
        case .session(let item): change(item.id) { try await $0.change(item.id, ["title": said]) }
        case .folder(let project): change { try await $0.change(project: project.id, ["name": said]) }
        }
      }
    }
    .alert("\u{201C}\(removed?.project.name ?? "")\u{201D} 폴더를 뺄까요?", isPresented: Binding(get: { removed != nil }, set: { if !$0 { removed = nil } }), presenting: removed) { what in
      Button("취소", role: .cancel) {}
      Button("빼기", role: .destructive) { remove(what.project, anyway: false) }
    } message: { what in Text(Self.loss(what.sessions, schedules: what.schedules)) }
    .alert("그래도 \u{201C}\(unsaved?.project.name ?? "")\u{201D} 폴더를 뺄까요?", isPresented: Binding(get: { unsaved != nil }, set: { if !$0 { unsaved = nil } }), presenting: unsaved) { what in
      Button("취소", role: .cancel) {}
      Button("변경까지 지우고 빼기", role: .destructive) { remove(what.project, anyway: true) }
    } message: { what in Text("\(what.why) 빼면 영영 사라집니다.") }
    .alert(problem, isPresented: Binding(get: { !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
  }

  private func botRow(_ bot: Bot) -> some View {
    let needs = bot.needs ?? 0
    let chosen = store.item(talk.current)?.thread.botID == bot.id
    return HStack(spacing: 0) {
      Button {
        guard opening == nil else { return }
        opening = bot.id
        let before = talk.current
        Task {
          defer { opening = nil }
          do {
            let id = try await store.openTalk(with: bot)
            // Gone elsewhere meanwhile, the user is left there.
            if talk.drawer.isOpen, talk.current == before { talk.pick(id) }
          } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
        }
      } label: {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 3) {
            Text(bot.called).font(Letters.answer).foregroundStyle(Theme.ink)
            Text(needs > 0 ? "확인할 것 \(needs)개" : bot.running == true ? "일하는 중" : bot.about ?? "").font(Letters.meta).foregroundStyle(Theme.text3)
          }
          .lineLimit(1)
          Spacer(minLength: 0)
          if opening == bot.id { ProgressView().controlSize(.small) } else { StateMark(needs > 0 ? .waits : bot.running == true ? .works : .none) }
        }
        .padding(.leading, 14).padding(.vertical, 10).contentShape(.rect)
      }
      .buttonStyle(.plain).accessibilityIdentifier("bot")
      Button { self.bot = bot } label: { Image(systemName: "info.circle").font(.system(size: 15)).foregroundStyle(Theme.text2).frame(width: 44, height: 44).contentShape(.rect) }
        .buttonStyle(.plain).disabled(opening != nil).accessibilityLabel("\(bot.name)의 확인할 것과 예약").accessibilityIdentifier("botInfo")
    }
    .background(chosen ? Theme.pressed : Theme.side1, in: .rect(cornerRadius: Radius.button))
  }

  private func below(_ title: String, _ symbol: String, _ action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 10) { Image(systemName: symbol).frame(width: 20); Text(title) }
        .font(Letters.label).foregroundStyle(Theme.text2).padding(.horizontal, 22).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
    }
    .buttonStyle(.plain)
  }

  private var isFolder: Bool { if case .folder = renamed { true } else { false } }

  private var actions: SessionRow.Actions {
    SessionRow.Actions(
      pick: { talk.pick($0) }, rename: { name = $0.thread.title; renamed = .session($0) },
      archive: { id in change { try await $0.archive(id) } }, pin: { id, on in change(id) { try await $0.pin(id, on) } }, stop: { id in change(id) { try await $0.stop(id) } })
  }

  private func change(_ session: String? = nil, _ what: @escaping @Sendable (BridgeClient) async throws -> Void) {
    guard let client = store.client else { return }
    let news = session.flatMap(store.item).map(store.isNews) ?? false
    Task {
      do { try await what(client) } catch {
        // The question for the name may still be on its way out, and a second one is not shown over it.
        try? await Task.sleep(for: .seconds(0.5))
        problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text
      }
      if let session { await store.load(after: session, wasNews: news) } else { await store.load() }
    }
  }

  private func start(in project: Project, _ chosen: NewSession? = nil) {
    var chosen = chosen
    if apart == project.id { chosen = chosen ?? NewSession(project_id: project.id); chosen?.use_worktree = true }
    apart = nil
    Task {
      do {
        guard let id = try await store.start(in: project, chosen) else { return }
        started += 1
        shut.remove(project.id)
        keep()
        // Whoever has gone on reading meanwhile is not taken away from it.
        if talk.drawer.isOpen { talk.pick(id) }
      } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }

  /// As on the Mac: the usual one first, then every CLI with its models.
  @ViewBuilder private func choices(_ project: Project) -> some View {
    let all = store.providers
    Button { start(in: project) } label: {
      Text("새 세션")
      if let model = all?.usualOne?.usualModel { Text(model.label) }
    }
    ForEach((all?.providers ?? []).filter { $0.installed != false && !$0.models.isEmpty }, id: \.id) { one in
      Menu(one.name ?? one.id) {
        ForEach(one.models) { model in Button(model.label) { start(in: project, Providers.with(one, model.id, in: project.id)) } }
      }
    }
    Toggle("복사본에서 따로 작업", systemImage: "arrow.triangle.branch", isOn: Binding(get: { apart == project.id }, set: { apart = $0 ? project.id : nil })).menuActionDismissBehavior(.disabled)
  }

  // MARK: Folders

  private func turn(_ id: String) {
    withAnimation(Motion.unfold.animation(still: still)) { if shut.remove(id) == nil { shut.insert(id) } }
    keep()
  }
  private func keep() { UserDefaults.standard.set(shut.sorted(), forKey: "shutFolders") }

  /// The most urgent thing inside, told while it is shut.
  private func state(of items: [BoardItem]) -> StateMark.State {
    if items.contains(where: { !$0.pendingPermissions.isEmpty }) { return .waits }
    if items.contains(where: \.thread.running) { return .works }
    return items.contains(where: store.isNews) ? .news : .none
  }
  private static func said(_ state: StateMark.State) -> String {
    switch state {
    case .waits: ", 내 답을 기다리는 세션 있음"
    case .works: ", 도는 세션 있음"
    case .news: ", 새 답 있음"
    case .none: ""
    }
  }

  private func label(_ text: String) -> some View {
    Text(text).font(Letters.meta).foregroundStyle(Theme.text3).padding(.horizontal, 14).padding(.top, 20).padding(.bottom, 4).accessibilityAddTraits(.isHeader)
  }

  private func arrow(_ open: Bool) -> some View {
    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text3).rotationEffect(.degrees(open ? 90 : 0))
  }

  private func head(_ group: FolderGroup, open: Bool, fixed: Bool) -> some View {
    let state = open ? .none : state(of: group.items)
    return Button { if !fixed { turn(group.id) } } label: {
      HStack(spacing: 6) {
        Text(group.name)
        Text("\(group.folders.count)").monospacedDigit()
        if !fixed { arrow(open) }
        Spacer(minLength: 0)
        StateMark(state)
      }
      .font(Letters.meta).foregroundStyle(Theme.text3).padding(.horizontal, 14).padding(.top, 14).frame(minHeight: 44, alignment: .center).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(group.name), 폴더 \(group.folders.count)개\(Self.said(state))").accessibilityValue(open ? "펼침" : "접음").accessibilityAddTraits(.isHeader).accessibilityIdentifier("group")
  }

  private func folder(_ folder: Folder, open: Bool, fixed: Bool) -> some View {
    let project = folder.project
    let state = open ? .none : state(of: folder.rows.map(\.item))
    return HStack(spacing: 0) {
      Button { if !fixed, !folder.rows.isEmpty { turn(folder.id) } } label: {
        HStack(spacing: 6) {
          Text(project.name).font(Letters.link).foregroundStyle(folder.rows.isEmpty ? Theme.text2 : Theme.ink).lineLimit(1)
          if !folder.rows.isEmpty {
            if !open { Text("\(folder.rows.count)").font(Letters.meta).foregroundStyle(Theme.text3).monospacedDigit() }
            if !fixed { arrow(open) }
          }
          Spacer(minLength: 0)
          StateMark(state)
        }
        .padding(.leading, 14).frame(minHeight: 44).contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(folder.rows.isEmpty ? "\(project.name), 세션 없음" : "\(project.name), 세션 \(folder.rows.count)개\(Self.said(state))")
      .accessibilityValue(folder.rows.isEmpty ? "" : open ? "펼침" : "접음").accessibilityIdentifier("folder")
      Menu { choices(project) } label: {
        ZStack {
          if store.starting == project.id { ProgressView().controlSize(.small) } else { Image(systemName: "plus").font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.text2) }
        }
        .frame(width: 44, height: 44).contentShape(.rect)
      }
      .disabled(store.starting != nil).buttonStyle(.plain).accessibilityLabel("\(project.name)에 새 세션").accessibilityIdentifier("newSession")
    }
    .contentShape(.contextMenuPreview, .rect(cornerRadius: Radius.button))
    .contextMenu {
      Button("이름 바꾸기", systemImage: "pencil") { name = project.name; renamed = .folder(project) }
      Picker("그룹 옮기기", systemImage: "folder", selection: Binding(get: { Folders.group(of: project) }, set: { to in change { try await $0.change(project: project.id, ["group_name": to]) } })) {
        ForEach(FolderGroup.names, id: \.self) { Text($0).tag($0) }
      }
      .pickerStyle(.menu)
      Button("폴더 순서 바꾸기", systemImage: "arrow.up.arrow.down") { order = .folders }
      if folder.rows.count(where: { $0.depth == 0 }) > 1, !fixed { Button("세션 순서 바꾸기", systemImage: "list.bullet") { order = .sessions(folder) } }
      Button("목록에서 빼기", systemImage: "minus.circle", role: .destructive) { ask(toRemove: project) }
    }
  }

  /// The Mac deletes its sessions along with it, also those that were put away: how many has to be seen first.
  private func ask(toRemove project: Project) {
    // One question at a time: another folder must not come into it while it is read.
    guard !counting, removed == nil, let client = store.client else { return }
    counting = true
    Task {
      defer { counting = false }
      do {
        let all = try await client.everyone().filter { $0.projectID == project.id }
        let timed = try await client.schedules().count { $0.project == project.id }
        // Something else was opened meanwhile, or the drawer was left.
        guard !covered else { return }
        removed = Removed(project: project, sessions: all, schedules: timed)
      } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }
  private var covered: Bool {
    !talk.drawer.isOpen || settings || newFolder || newBot || bot != nil || order != nil || renamed != nil || removed != nil || unsaved != nil || talk.waiting != nil || !problem.isEmpty
  }
  private func remove(_ project: Project, anyway: Bool) {
    guard let client = store.client else { return }
    Task {
      do {
        try await client.delete(project: project.id, anyway: anyway)
        await store.gone(project: project.id)
      } catch {
        // Over the question before, or over a page that was opened meanwhile, it would not come up. One that is on its way
        // out still counts. Nothing is gone yet: when the user stays away, the folder just stays.
        var free = 0
        for _ in 0..<30 where free < 2 {
          try? await Task.sleep(for: .seconds(0.3))
          free = covered ? 0 : free + 1
        }
        guard free == 2, client === store.client else { return }
        if case BridgeError.dirty(let why) = error, !anyway { unsaved = Unsaved(project: project, why: why) }
        else { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      }
    }
  }
  static func loss(_ sessions: [SessionInfo], schedules: Int = 0) -> String {
    let away = sessions.filter(\.archived).count, copies = sessions.filter { $0.worktree != nil }.count
    return [
      sessions.isEmpty ? "세션이 없는 폴더입니다." : "이 폴더의 세션 \(sessions.count)개\(away > 0 ? "(보관한 \(away)개 포함)" : "")와 대화 기록이 모두 지워지며 되돌릴 수 없습니다.",
      sessions.contains(where: \.running) ? "하던 일도 멈춥니다." : "", schedules > 0 ? "예약 \(schedules)개도 지워집니다." : "",
      copies > 0 ? "워크트리 \(copies)개도 지워지고, 합치지 않은 변경은 사라집니다." : "", "맥에 있는 폴더와 파일은 그대로 남습니다.",
    ].filter { !$0.isEmpty }.joined(separator: " ")
  }
}

/// Of its own, so that one session that changes does not draw all of them.
private struct SessionRow: View {
  struct Actions {
    let pick: (String) -> Void
    let rename: (BoardItem) -> Void
    let archive: (String) -> Void
    let pin: (String, Bool) -> Void
    let stop: (String) -> Void
  }
  let item: BoardItem
  /// 0 outside of a folder.
  var depth = 0
  /// The folder, where the row does not stand in it.
  var place: String?
  var from: String?
  let chosen: Bool
  let news: Bool
  let actions: Actions

  var body: some View {
    Button { actions.pick(item.id) } label: {
      HStack(alignment: .center, spacing: 10) {
        VStack(alignment: .leading, spacing: 3) {
          Text(item.thread.title).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(1)
          under.font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1)
        }
        Spacer(minLength: 0)
        if item.thread.pinned { Image(systemName: "pin.fill").font(.system(size: 11)).foregroundStyle(Theme.text3).accessibilityLabel("고정함") }
        StateMark(item, news: news)
      }
      .padding(.leading, depth == 0 ? 0 : 12 + CGFloat(min(depth - 1, 3)) * 18)
      .padding(.horizontal, 14).padding(.vertical, 10)
      .background(chosen ? Theme.pressed : Theme.side1, in: .rect(cornerRadius: Radius.button))
      .contentShape(.rect)
    }
    .buttonStyle(.plain).accessibilityIdentifier("row")
    .contentShape(.contextMenuPreview, .rect(cornerRadius: Radius.button))
    .contextMenu {
      Button("이름 바꾸기", systemImage: "pencil") { actions.rename(item) }
      Button(item.thread.pinned ? "고정 풀기" : "고정", systemImage: item.thread.pinned ? "pin.slash" : "pin") { actions.pin(item.id, !item.thread.pinned) }
      Button("보관", systemImage: "archivebox") { actions.archive(item.id) }
      if item.thread.running { Button("멈추기", systemImage: "stop", role: .destructive) { actions.stop(item.id) } }
    }
  }

  private var under: Text {
    let now: String? = if let ask = item.pendingPermissions.first { ask.isQuestion ? "질문" : "승인" } else if item.thread.running { item.thread.doing ?? "답하는 중" } else { ServerDate.parse(item.thread.updatedAt).map { Say.ago($0) } }
    return Text([place, from.map { "상위: \($0)" }, now].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", "))
  }
}
