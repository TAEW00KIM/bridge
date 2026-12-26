import SwiftUI

/// How much of what the subscriptions allow is used, as the sidebar of the Mac tells it.
struct UsageView: View {
  @Environment(BridgeStore.self) private var store
  /// Asked for one by one: Gemini takes the Mac some seconds, and together with Claude it is not waited for.
  private static let names = [("claude", "Claude"), ("agy", "Gemini")]
  @State private var found: [String: UsageLimits] = [:]
  @State private var problems: [String: String] = [:]

  var body: some View {
      ScrollView {
        VStack(alignment: .leading, spacing: 28) { ForEach(Self.names, id: \.0) { one($0.1, found[$0.0], problems[$0.0]) } }
          .padding(Theme.side).frame(maxWidth: .infinity, alignment: .leading)
      }
      .background(Theme.paper)
      .refreshable { await load(fresh: true) }
      .navigationTitle("사용량").navigationBarTitleDisplayMode(.inline)
    .task { await load() }
  }

  private func load(fresh: Bool = false) async {
    async let a: Void = load("claude", fresh)
    async let b: Void = load("agy", fresh)
    _ = await (a, b)
  }

  private func load(_ id: String, _ fresh: Bool) async {
    guard let client = store.client else { return }
    do {
      if let now = try await client.usage(of: id, fresh: fresh) { found[id] = now }
      problems[id] = nil
    } catch is CancellationError {} catch { problems[id] = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
  }

  private func one(_ name: String, _ limits: UsageLimits?, _ problem: String?) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(name).font(Letters.heading).foregroundStyle(Theme.ink).accessibilityAddTraits(.isHeader)
      if let problem { say(problem) }
      switch limits?.status {
      case "ok":
        row("5시간", limits?.fiveHour)
        row("한 주", limits?.weekly)
        // The Mac goes on telling what it knew when it cannot ask anew.
        if let at = limits?.fetchedAt.flatMap(UsageLimits.date) { Text("\(Say.ago(at)) 확인").font(Letters.meta).foregroundStyle(Theme.text3) }
      case "login_required": say("맥에서 로그인해야 합니다.")
      case nil: if problem == nil { ProgressView() }
      default: say("맥이 확인하지 못했습니다.")
      }
    }
  }

  private func say(_ text: String) -> some View { Text(text).font(Letters.label).foregroundStyle(Theme.text2) }

  private func row(_ label: String, _ window: UsageLimits.Window?) -> some View {
    let used = window.map { Int(min(max(100 - $0.remainingPct, 0), 100).rounded()) }
    let tone = (used ?? 0) >= 90 ? Theme.danger : (used ?? 0) >= 75 ? Theme.accent : Theme.ink
    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text(label).foregroundStyle(Theme.text2)
        Spacer()
        Text(used.map { "\($0)% 씀" } ?? "기록 없음").foregroundStyle(tone).monospacedDigit()
      }
      if let used {
        GeometryReader { space in
          Rectangle().fill(Theme.soft).overlay(alignment: .leading) { Rectangle().fill(tone).frame(width: used > 0 ? max(space.size.width * CGFloat(used) / 100, 3) : 0) }
        }
        .frame(height: 4).clipShape(.rect(cornerRadius: 2)).accessibilityHidden(true)
      }
      if let at = window?.resetsAt.flatMap(UsageLimits.date) { Text("\(at.formatted(.dateTime.locale(Locale(identifier: "ko_KR")).month().day().hour().minute()))에 다시 채워짐").font(Letters.meta).foregroundStyle(Theme.text3) }
    }
    .font(Letters.label).accessibilityElement(children: .combine)
  }
}
