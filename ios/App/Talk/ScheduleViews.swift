import SwiftUI

/// Words that are a button, as high as a finger needs.
struct Tall: ButtonStyle {
  @Environment(\.isEnabled) private var on
  func makeBody(configuration: Configuration) -> some View { configuration.label.frame(minHeight: 44).contentShape(.rect).opacity(configuration.isPressed || !on ? 0.5 : 1) }
}

/// One schedule: when it runs, whether it does, and a way to run it now.
struct ScheduleRow: View {
  let schedule: Schedule
  /// Where it belongs, when that is not plain from the page.
  var place: String?
  let client: BridgeClient
  /// False when the Mac could not be asked again.
  let onChange: () async -> Bool
  @State private var open = false
  @State private var said = ""
  @State private var busy = false
  /// As the finger left it, until the Mac has said the same.
  @State private var wanted: Bool?
  @State private var changing = false

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 12) {
        Button { open.toggle() } label: {
          VStack(alignment: .leading, spacing: 3) {
            Text(schedule.name).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(open ? nil : 1)
            Text([schedule.when, place].compactMap(\.self).joined(separator: ", ")).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(open ? nil : 1)
          }
          .multilineTextAlignment(.leading).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityValue(open ? "펼침" : "접음").accessibilityIdentifier("schedule")
        Toggle(schedule.name, isOn: Binding(get: { wanted ?? schedule.enabled }, set: { turn($0) })).labelsHidden().tint(Theme.ink).disabled(changing)
      }
      if schedule.failed || open, !schedule.outcome.isEmpty { Text(schedule.outcome).font(Letters.meta).foregroundStyle(schedule.failed ? Theme.danger : Theme.text2) }
      if open {
        Text(schedule.prompt).font(Letters.label).foregroundStyle(Theme.text2).textSelection(.enabled)
        if !schedule.only.isEmpty { Text(schedule.only).font(Letters.meta).foregroundStyle(Theme.text3) }
        Text(schedule.last.flatMap(ServerDate.parse).map { "마지막 실행 \(Say.ago($0))" } ?? "아직 실행한 적이 없습니다").font(Letters.meta).foregroundStyle(Theme.text3)
        Button("지금 돌리기") { run() }.buttonStyle(Tall()).font(Letters.link).foregroundStyle(Theme.ink).disabled(busy).accessibilityLabel("지금 돌리기: \(schedule.name)").accessibilityIdentifier("runNow")
      }
      if !said.isEmpty { Text(said).font(Letters.meta).foregroundStyle(Theme.text2) }
    }
    .padding(.vertical, 6)
    // Told anew by the Mac: that counts, and not what the finger did before.
    .onChange(of: schedule) { _, _ in if !changing { wanted = nil } }
  }

  private func turn(_ on: Bool) {
    wanted = on
    changing = true
    Task {
      defer { changing = false }
      do { try await client.change(schedule: schedule.id, on: on); said = "" } catch {
        said = (error as? BridgeError)?.text ?? BridgeError.unreachable.text
        wanted = nil
        return
      }
      // The Mac has it. Without a new list the switch stays where it was put.
      if await onChange() { wanted = nil }
    }
  }

  private func run() {
    busy = true
    Task {
      do {
        said = switch try await client.run(schedule: schedule.id) {
        case .began: "시작했습니다."
        case .busy: "지금 일하는 중이라 돌리지 않았습니다."
        case .nothingNew: "새로 알릴 것이 없었습니다."
        }
      } catch { said = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      _ = await onChange()
      busy = false
    }
  }
}

/// Everything that starts by itself, of the bots and of the projects.
struct SchedulesView: View {
  @Environment(BridgeStore.self) private var store
  @State private var found: [Schedule]?
  @State private var problem = ""
  @State private var reading = 0

  var body: some View {
    let bots = Dictionary(store.bots.map { ($0.id, $0.name) }) { a, _ in a }, projects = Dictionary(store.projects.map { ($0.id, $0.name) }) { a, _ in a }
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 8) {
          if let client = store.client {
            ForEach(found ?? []) { one in ScheduleRow(schedule: one, place: one.bot.flatMap { bots[$0] } ?? projects[one.project], client: client) { await load() } }
          }
        }
        .padding(.horizontal, Theme.side).padding(.bottom, 30)
      }
      .background(Theme.paper)
      .refreshable { _ = await load() }
      .overlay {
        if let found { if found.isEmpty { Text("저절로 시작하는 일이 없습니다. 예약은 맥에서 더하고 고칩니다.").foregroundStyle(Theme.text2).multilineTextAlignment(.center).padding(Theme.side) } }
        else if problem.isEmpty { ProgressView() } else { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) }
      }
      .alert(problem, isPresented: Binding(get: { found != nil && !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
      .navigationTitle("예약").navigationBarTitleDisplayMode(.inline)
    .task { _ = await load() }
  }

  private func load() async -> Bool {
    guard let client = store.client else { return false }
    reading += 1
    let mine = reading
    do {
      let now = try await client.schedules()
      if mine == reading { problem = ""; found = now }
      return true
    } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    return false
  }
}
