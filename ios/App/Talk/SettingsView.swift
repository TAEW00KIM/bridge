import SwiftUI
import UIKit

/// Light or dark, of this phone alone.
enum Look: String, CaseIterable {
  case system, light, dark
  var name: String { switch self { case .system: "시스템"; case .light: "밝게"; case .dark: "어둡게" } }
  static let key = "look"

  /// Set on the window: sheets and the drawer, which is UIKit's, take it from there.
  @MainActor static func wear() {
    let style: UIUserInterfaceStyle = switch Look(rawValue: UserDefaults.standard.string(forKey: key) ?? "") { case .light: .light; case .dark: .dark; default: .unspecified }
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
      for window in scene.windows where window.overrideUserInterfaceStyle != style { window.overrideUserInterfaceStyle = style }
    }
  }
}

struct SettingsView: View {
  enum Leaving { case address, out }
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  let onOpen: (String) -> Void
  /// Done when this page is gone: with the address the whole screen changes.
  let onLeave: (Leaving) -> Void
  @AppStorage(Look.key) private var look = Look.system.rawValue
  @State private var push = Push.shared
  @State private var about: MacAbout?
  @State private var problem = ""
  @State private var asks = false
  @State private var unreached = false
  @State private var leaving = false

  var body: some View {
    NavigationStack {
      Form {
        Section {
          NavigationLink("사용량") { UsageView() }.accessibilityIdentifier("usage")
          NavigationLink("보관함") { ArchiveView(onOpen: onOpen) }.accessibilityIdentifier("archive")
          NavigationLink("예약") { SchedulesView() }.accessibilityIdentifier("schedules")
        }
        .listRowBackground(Theme.field)
        Section {
          NavigationLink { NoticesView() } label: { LabeledContent("알림", value: push.wanted && !push.denied ? "켬" : "끔") }.accessibilityIdentifier("notices")
          Picker("화면", selection: $look) { ForEach(Look.allCases, id: \.rawValue) { Text($0.name).tag($0.rawValue) } }.accessibilityIdentifier("look")
          if Live.shared.served {
            Toggle("잠금 화면에 보이기", isOn: Binding(get: { Live.shared.wanted && Live.shared.allowed }, set: { on in Task { await Live.shared.turn(on) } }))
              .tint(Theme.ink).disabled(!Live.shared.allowed).accessibilityIdentifier("live")
          }
        } footer: {
          if Live.shared.served { Text(Live.shared.allowed ? "잠금 화면에는 도는 세션과 답을 기다리는 세션의 수만 보입니다." : "잠금 화면에 보이려면 iPhone의 설정에서 브릿지의 실시간 현황을 켜야 합니다.").foregroundStyle(Theme.text3) }
        }
        .listRowBackground(Theme.field)
        Section {
          NavigationLink { ModelPage() } label: { LabeledContent("새 세션의 모델", value: model) }.accessibilityIdentifier("usualModel")
          Picker("실행 중에 보내면", selection: Binding(get: { store.settings?.general.busySendMode ?? .steer }, set: { change(.busy($0)) })) {
            Text("끼어들기").tag(BusyMode.steer)
            Text("대기열").tag(BusyMode.queue)
            Text("중단 후 전송").tag(BusyMode.interrupt)
          }
          .accessibilityIdentifier("busy")
        } footer: { Text("맥에도 적용됩니다.").foregroundStyle(Theme.text3) }
        .disabled(store.settings == nil).listRowBackground(Theme.field)
        Section {
          LabeledContent("맥", value: store.client?.address.shortName ?? "")
          LabeledContent("상태", value: store.problem == nil ? store.loaded ? "연결됨" : "연결하는 중" : "연결 안 됨").accessibilityIdentifier("macState")
          if let version = about?.version, !version.isEmpty { LabeledContent("맥의 Bridge", value: version + (about?.commit.map { $0.isEmpty ? "" : " (\($0.prefix(7)))" } ?? "")).accessibilityIdentifier("macVersion") }
          LabeledContent("이 앱", value: Self.version)
        } footer: { if let problem = store.problem { Text(problem).foregroundStyle(Theme.text3) } }
        .listRowBackground(Theme.field)
        Section {
          Button("주소 바꾸기") { onLeave(.address); dismiss() }.foregroundStyle(Theme.ink)
          Button(role: .destructive) { asks = true } label: {
            HStack { Text("이 폰의 연결 끊기").foregroundStyle(Theme.danger); if leaving { Spacer(); ProgressView().controlSize(.small) } }
          }
          .accessibilityIdentifier("disconnect")
        }
        .listRowBackground(Theme.field)
      }
      .disabled(leaving)
      .scrollContentBackground(.hidden).background(Theme.paper).foregroundStyle(Theme.ink)
      .navigationTitle("설정").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() }.disabled(leaving) } }
      .alert("이 폰의 연결을 끊을까요?", isPresented: $asks) {
        Button("취소", role: .cancel) {}
        Button("끊기", role: .destructive) { leave(anyway: false) }
      } message: { Text("이 폰의 열쇠를 지웁니다. 다시 쓰려면 맥에서 번호를 보고 허용해야 합니다. 맥의 기기 목록에 남는 이 폰은 맥의 설정에서 지울 수 있습니다.") }
      .alert("맥에 닿지 않습니다", isPresented: $unreached) {
        Button("취소", role: .cancel) {}
        Button("그래도 끊기", role: .destructive) { leave(anyway: true) }
      } message: { Text("지금 끊으면 맥에 이 폰의 알림 등록이 남습니다. 맥의 설정, 기기에서 이 폰을 지우면 함께 없어집니다.") }
      .alert(problem, isPresented: Binding(get: { !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
    }
    .interactiveDismissDisabled(leaving)
    .onChange(of: look) { Look.wear() }
    // Also when the Mac is there again.
    .task(id: store.problem == nil) {
      // Where the CLIs do not answer, what is set is still seen.
      async let known: Void = store.loadSettings()
      async let models: Void = store.loadModels(anew: true)
      if let now = try? await store.client?.about() { about = now }
      _ = await (known, models)
      if let client = store.client, !leaving { await push.refresh(client) }
    }
  }

  private var model: String { store.providers?.usualOne?.usualModel?.label ?? "" }

  private func change(_ what: MacSettings.Change) { Task { if let wrong = await store.change(what) { problem = wrong } } }

  private func leave(anyway: Bool) {
    guard !leaving, let client = store.client else { return }
    leaving = true
    push.signsOff()
    Task {
      let quiet = await Live.shared.signOff(client, anyway: anyway)
      if quiet, await push.signOff(client, anyway: anyway) { onLeave(.out); return dismiss() }
      if quiet { Live.shared.stay(client) }
      push.signedOff()
      leaving = false
      unreached = true
    }
  }

  private static let version: String = {
    let all = Bundle.main.infoDictionary
    return "\(all?["CFBundleShortVersionString"] as? String ?? "") (\(all?["CFBundleVersion"] as? String ?? ""))"
  }()
}

/// What a new session begins with. Choosing one also chooses its CLI, as the two settings of the Mac do together.
private struct ModelPage: View {
  @Environment(BridgeStore.self) private var store
  @State private var problem = ""

  var body: some View {
    let all = (store.providers?.providers ?? []).filter { $0.installed != false && !$0.models.isEmpty && store.settings?.models[$0.id] != nil }
    Form {
      ForEach(all, id: \.id) { one in
        Section(one.name ?? one.id) {
          if one.id != "claude" { row("자동", under: "가장 새 모델\(one.newestModel.map { ", 지금은 \($0.label)" } ?? "")", MacSettings.auto, one) }
          // Set on the Mac and no longer in its list: what holds now is still seen.
          if let now = store.settings?.models[one.id], now != MacSettings.auto, !one.models.contains(where: { $0.id == now }) { row(now, under: nil, now, one) }
          ForEach(one.models) { row($0.label, under: nil, $0.id, one) }
        }
        .listRowBackground(Theme.field)
      }
      Section {} footer: { Text("맥에도 적용됩니다. 고른 모델의 에이전트가 맥의 기본 에이전트가 됩니다.").foregroundStyle(Theme.text3) }
    }
    .scrollContentBackground(.hidden).background(Theme.paper).foregroundStyle(Theme.ink)
    .overlay { if all.isEmpty { if store.problem == nil { ProgressView() } else { Text(store.problem ?? "").foregroundStyle(Theme.text2).padding(Theme.side) } } }
    .navigationTitle("새 세션의 모델").navigationBarTitleDisplayMode(.inline)
    .alert(problem, isPresented: Binding(get: { !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
  }

  private func row(_ name: String, under: String?, _ id: String, _ one: Providers.One) -> some View {
    let chosen = store.providers?.defaultProvider == one.id && store.settings?.models[one.id] == id
    return Button { Task { if let wrong = await store.change(.model(id, of: one.id)) { problem = wrong } } } label: {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text(name)
          if let under { Text(under).font(Letters.meta).foregroundStyle(Theme.text3) }
        }
        Spacer(minLength: 0)
        if chosen { Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).accessibilityHidden(true) }
      }
      .contentShape(.rect)
    }
    .buttonStyle(.plain).accessibilityAddTraits(chosen ? .isSelected : []).accessibilityIdentifier("model")
  }
}

private struct NoticesView: View {
  @Environment(BridgeStore.self) private var store
  @State private var push = Push.shared
  @State private var said = ""
  @State private var problem = ""
  @State private var busy = false
  /// In the words of the Mac (src/components/SettingsPanel.tsx).
  private static let events = [("permission", "승인 요청"), ("question", "선택 요청"), ("done", "작업 완료"), ("error", "실행 오류"), ("childReport", "하위 세션 보고")]
  private static let waits: [Double] = [0, 30, 90, 300, 600]

  var body: some View {
    Form {
      Section {
        Toggle("이 폰으로 알림 받기", isOn: Binding(get: { push.wanted && !push.denied }, set: { on in busy = true; Task { await push.turn(on); busy = false } }))
          .disabled(busy || push.server != .ready && !push.wanted).accessibilityIdentifier("push")
        if push.denied { Button("iPhone 설정 열기") { if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) } } }
        if push.registered, push.wanted, !push.denied { Button("시험 알림 보내기") { busy = true; Task { said = await push.test(); busy = false } }.disabled(busy) }
      } footer: { Text(under).foregroundStyle(Theme.text3) }
      .listRowBackground(Theme.field)
      if let notify = store.settings?.notify {
        Section {
          ForEach(Self.events, id: \.0) { id, name in
            Toggle(name, isOn: Binding(get: { store.settings?.notify.events[id] ?? false }, set: { change(.event(id, $0)) })).accessibilityIdentifier("event-\(id)")
          }
          Picker("완료를 알릴 작업", selection: Binding(get: { notify.doneMinSeconds }, set: { change(.doneAfter($0)) })) {
            // Another number can be set on the Mac.
            ForEach(Set(Self.waits + [notify.doneMinSeconds]).sorted(), id: \.self) { Text(Self.said($0)).tag($0) }
          }
          .disabled(notify.events["done"] != true).accessibilityIdentifier("doneAfter")
        } header: { Text("받을 알림") } footer: { Text("맥에서 푸시를 받는 다른 기기도 함께 바뀝니다.").foregroundStyle(Theme.text3) }
        .listRowBackground(Theme.field)
      }
    }
    .tint(Theme.ink)
    .scrollContentBackground(.hidden).background(Theme.paper).foregroundStyle(Theme.ink)
    .navigationTitle("알림").navigationBarTitleDisplayMode(.inline)
    .alert(problem, isPresented: Binding(get: { !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
    .task { if let client = store.client { await push.refresh(client) } }
  }

  private var under: String {
    if push.denied { return "iPhone의 설정에서 브릿지의 알림이 꺼져 있습니다." }
    if !push.problem.isEmpty { return push.problem }
    switch push.server {
    case .notConnected: return "맥의 Bridge에 알림을 보낼 서버가 아직 연결되지 않았습니다."
    case .old: return "맥의 Bridge가 옛 버전이라 알림을 보내지 못합니다."
    default: return said.isEmpty ? "세션의 내용은 알림에 나오지 않습니다." : said
    }
  }

  private func change(_ what: MacSettings.Change) { Task { if let wrong = await store.change(what) { problem = wrong } } }

  static func said(_ seconds: Double) -> String {
    let all = Int(seconds), minutes = all / 60, rest = all % 60
    if all == 0 { return "모두" }
    return [minutes > 0 ? "\(minutes)분" : "", rest > 0 ? "\(rest)초" : ""].filter { !$0.isEmpty }.joined(separator: " ") + " 넘게 걸린 것"
  }
}
