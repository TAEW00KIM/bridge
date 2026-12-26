import SwiftUI

/// A bot from the words of the user or from one of the starting points: its name, its folder, what it has to know, and when it works by itself.
struct NewBotView: View {
  let onMade: (String) -> Void
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var chosen: BotTemplate?
  /// Shut meanwhile, by hand or by a notification: what comes late leads nowhere.
  @State private var shut = false
  /// Words of the user, and whether this Mac can make a draft of them.
  @State private var words = ""
  @State private var drafts = false
  @State private var drafting = false
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 4) {
          if drafts {
            VStack(alignment: .leading, spacing: 10) {
              Text("시키고 싶은 일").font(Letters.meta).foregroundStyle(Theme.text3)
              TextField("매일 아침 9시에 열린 이슈를 정리해 줘", text: $words, axis: .vertical).lineLimit(2...6).boxed().disabled(drafting).accessibilityIdentifier("wish")
              if !problem.isEmpty { Text(problem).font(Letters.label).foregroundStyle(Theme.danger) }
              Button { draft() } label: { if drafting { ProgressView().tint(Theme.paper) } else { Text("초안 만들기") } }
                .buttonStyle(BlockButton(filled: true)).disabled(drafting || words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("draft")
              Text("초안을 먼저 보여 줍니다. 확인하기 전에는 만들지 않습니다.").font(Letters.meta).foregroundStyle(Theme.text3)
            }
            .foregroundStyle(Theme.ink).padding(.bottom, 18)
          }
          ForEach(BotTemplate.all + (drafts ? BotTemplate.watching : [])) { one in
            Button { chosen = one } label: {
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                  Text(one.name).font(Letters.answer).foregroundStyle(Theme.ink)
                  Text(one.about).font(Letters.label).foregroundStyle(Theme.text2).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(Theme.text3)
              }
              .padding(.vertical, 12).contentShape(.rect)
            }
            .buttonStyle(.plain).disabled(drafting).accessibilityIdentifier("template")
          }
          if !drafts { Text("다른 봇은 맥에서 역할을 적어 만듭니다.").font(Letters.meta).foregroundStyle(Theme.text3).padding(.top, 12) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(Theme.side)
      }
      .background(Theme.paper)
      .navigationTitle("새 봇").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() }.disabled(store.making) } }
      .navigationDestination(item: $chosen) { Form(template: $0) { talk in if !shut { dismiss(); onMade(talk) } } }
    }
    .interactiveDismissDisabled(store.making)
    .task { if let client = store.client, let can = try? await client.drafts() { drafts = can } }
    .onDisappear { shut = true }
  }

  private func draft() {
    guard !drafting, let client = store.client else { return }
    drafting = true
    problem = ""
    let here = store.item(UserDefaults.standard.string(forKey: "lastSession") ?? "")?.thread.projectID
    Task {
      defer { drafting = false }
      do {
        let made = try await client.draft(words.trimmingCharacters(in: .whitespacesAndNewlines), in: here)
        guard !shut else { return }
        if let plan = made.plan { chosen = plan } else { problem = "맥이 넓은 권한을 적어 보내 초안을 쓰지 않았습니다. 다시 만들어 주세요." }
      } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }

  private struct Form: View {
    let template: BotTemplate
    let onMade: (String) -> Void
    @Environment(BridgeStore.self) private var store
    @State private var name = ""
    @State private var folder = ""
    @State private var said: [String: String] = [:]
    @State private var role = ""
    @State private var address = ""
    @State private var byItself = false
    @State private var at = Date.now
    @State private var problem = ""
    @State private var busy = false
    /// Made already: what is left is only to go there. It must not be made twice.
    @State private var made: String?

    /// As the server will write it.
    private var called: String { name.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ") }
    private var missing: Bool { !(1...40).contains(called.utf16.count) || folder.isEmpty || template.needed.contains { (said[$0] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } || role.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || template.needsAddress && page == nil }
    /// Only what everybody can see, as the Mac takes it.
    private var page: String? {
      let typed = address.trimmingCharacters(in: .whitespacesAndNewlines), whole = typed.contains("://") ? typed : "https://\(typed)"
      guard let url = URL(string: whole), ["http", "https"].contains(url.scheme?.lowercased()), url.host()?.contains(".") == true else { return nil }
      return whole
    }

    var body: some View {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          part("봇 이름") { TextField("봇 이름", text: $name).boxed().accessibilityIdentifier("botName") }
          if store.projects.isEmpty { Text("먼저 서랍의 \u{201C}새 폴더\u{201D}로 폴더를 하나 넣어 주세요.").font(Letters.label).foregroundStyle(Theme.text2) }
          else { part("폴더") {
            Picker("폴더", selection: $folder) { if folder.isEmpty { Text("고르기").tag("") }; ForEach(store.projects, id: \.id) { Text($0.name).tag($0.id) } }
              .tint(Theme.ink).frame(maxWidth: .infinity, minHeight: 46, alignment: .leading).background(Theme.soft, in: .rect(cornerRadius: Radius.button)).accessibilityIdentifier("botFolder")
          } }
          ForEach(template.needed, id: \.self) { label in
            part(label == "이름" ? "내 이름" : label) { TextField(label == "이름" ? "커밋이나 기록에 남는 이름" : label, text: Binding(get: { said[label] ?? "" }, set: { said[label] = String($0.prefix(1000)) }), axis: .vertical).lineLimit(1...3).boxed().accessibilityIdentifier("need \(label)") }
          }
          if template.needsAddress { part("살필 주소") { TextField("https://", text: $address).textInputAutocapitalization(.never).keyboardType(.URL).boxed().accessibilityIdentifier("botPage") } }
          if template.drafted { part("역할") { TextField("역할", text: $role, axis: .vertical).lineLimit(3...14).boxed().accessibilityIdentifier("botRole") } }
          if let mode = template.with.mode {
            part("권한") { Text(mode == .dontAsk ? "읽기만 합니다. 그 밖의 일은 묻지 않고 거절합니다." : mode == .acceptEdits ? "파일은 고치고, 명령은 실행하기 전에 묻습니다." : mode.said).font(Letters.label) }
          }
          if let timed = template.timed { VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: $byItself.animation()) {
              VStack(alignment: .leading, spacing: 3) {
                Text("\(timed.daily_time == nil ? timed.when : Schedule.said(timed.days).isEmpty ? "매일" : Schedule.said(timed.days)) 저절로 하기").font(Letters.answer)
                Text(byItself || template.drafted ? told(timed) : "끄면 예약은 꺼진 채로 만들어지고, 봇 화면에서 켤 수 있습니다.").font(Letters.meta).foregroundStyle(Theme.text3)
              }
            }
            .tint(Theme.ink).accessibilityIdentifier("byItself")
            if byItself || template.drafted, timed.daily_time != nil { DatePicker("시각", selection: $at, displayedComponents: .hourAndMinute).font(Letters.answer) }
          } }
          Text("더 알려 줄 것은 만든 뒤 대화에서 말하면 됩니다. 비밀번호나 열쇠는 적지 마세요.").font(Letters.meta).foregroundStyle(Theme.text3)
        }
        .foregroundStyle(Theme.ink).padding(Theme.side).disabled(busy || made != nil)
      }
      .scrollDismissesKeyboard(.interactively)
      .background(Theme.paper)
      .safeAreaInset(edge: .bottom, spacing: 0) {
        VStack(alignment: .leading, spacing: 8) {
          if !problem.isEmpty { Text(problem).font(Letters.label).foregroundStyle(Theme.danger) }
          Button(made == nil ? "만들기" : "대화 열기") { if let made { onMade(made) } else { make() } }.buttonStyle(BlockButton(filled: true)).disabled(busy || made == nil && missing).accessibilityIdentifier("makeBot")
        }
        .padding(.horizontal, Theme.side).padding(.vertical, 10).fades(.bottom)
      }
      .navigationTitle(template.name).navigationBarTitleDisplayMode(.inline).navigationBarBackButtonHidden(busy || made != nil)
      .onAppear {
        guard name.isEmpty else { return }
        name = template.name
        role = template.role
        address = template.timed?.watch_url ?? ""
        let here = store.item(UserDefaults.standard.string(forKey: "lastSession") ?? "")?.thread.projectID
        let given = store.projects.first { $0.id == template.with.project }?.id
        // The Mac could not tell which one was meant: then the user says it.
        folder = given ?? (template.drafted ? "" : store.projects.first { $0.id == here }?.id ?? store.projects.first?.id ?? "")
        let hour = (template.timed?.daily_time ?? "").split(separator: ":").compactMap { Int($0) }
        if hour.count == 2 { at = Calendar.current.date(bySettingHour: hour[0], minute: hour[1], second: 0, of: .now) ?? .now }
      }
    }

    private func told(_ timed: BotTemplate.Timed) -> String {
      let only = (timed.conditions ?? "").split(separator: ",")
      let all: [String?] = [timed.prompt, only.contains("active") ? "최근 10분 안에 맥을 썼을 때만 합니다." : nil, only.contains("commits") ? "지난번 뒤로 새 커밋이 있을 때만 합니다." : nil,
        timed.watch != nil && timed.watch_always != 1 ? "바뀐 것이 있을 때만 알립니다." : nil, timed.place == "fresh" || timed.watch != nil ? "할 때마다 새 대화를 엽니다." : nil]
      return all.compactMap(\.self).joined(separator: " ")
    }

    private func part(_ title: String, @ViewBuilder _ inside: () -> some View) -> some View {
      VStack(alignment: .leading, spacing: 6) { Text(title).font(Letters.meta).foregroundStyle(Theme.text3); inside() }
    }

    private func make() {
      guard !busy, made == nil else { return }
      busy = true
      problem = ""
      var timed = template.timed
      let time = Calendar.current.dateComponents([.hour, .minute], from: at)
      if timed?.daily_time != nil { timed?.daily_time = String(format: "%02d:%02d", time.hour ?? 9, time.minute ?? 0) }
      if template.needsAddress { timed?.watch_url = page }
      var plan = template
      plan.role = role.trimmingCharacters(in: .whitespacesAndNewlines)
      Task { [timed, plan] in
        defer { busy = false }
        do {
          let done = try await store.make(name: called, in: folder, plan, values: template.filled(said), timed, on: byItself)
          made = done.talk
          if done.on == byItself { onMade(done.talk) } else { problem = "봇은 만들었지만 예약을 켜지 못했습니다. 봇 화면에서 켜 주세요." }
        } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      }
    }
  }
}

private extension View {
  func boxed() -> some View { font(Letters.answer).autocorrectionDisabled().padding(.horizontal, 14).padding(.vertical, 10).frame(minHeight: 46).background(Theme.soft, in: .rect(cornerRadius: Radius.button)) }
}
