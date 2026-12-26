import SwiftUI

/// The one sign of a session's state, always at the same place at the end of its row.
struct StateMark: View {
  enum State { case waits, works, news, none }
  let state: State
  @SwiftUI.State private var turned = false
  @Environment(\.accessibilityReduceMotion) private var still

  init(_ item: BoardItem, news: Bool) { state = !item.pendingPermissions.isEmpty ? .waits : item.thread.running ? .works : news ? .news : .none }
  init(_ state: State) { self.state = state }

  var body: some View {
    ZStack {
      switch state {
      case .waits: Circle().fill(Theme.accent).frame(width: 9, height: 9)
      case .news: Circle().fill(Theme.ink).frame(width: 7, height: 7)
      case .works:
        Circle().trim(from: 0, to: 0.7).stroke(Theme.text2, style: StrokeStyle(lineWidth: 1.6, lineCap: .round)).frame(width: 13, height: 13)
          .rotationEffect(.degrees(turned ? 360 : 0))
          .onAppear { if !still { withAnimation(.linear(duration: 1.1).repeatForever(autoreverses: false)) { turned = true } } }
      case .none: EmptyView()
      }
    }
    .frame(width: 16, height: 16)
    .accessibilityHidden(true)
  }
}

/// Time since a run began, counted on.
struct Elapsed: View {
  let since: Date
  var body: some View {
    TimelineView(.periodic(from: since, by: 1)) { t in Text(Self.text(t.date.timeIntervalSince(since))).monospacedDigit() }
  }
  static func text(_ s: TimeInterval) -> String {
    let n = max(0, Int(s))
    return n < 60 ? "\(n)초" : n < 3600 ? "\(n / 60)분 \(n % 60)초" : "\(n / 3600)시간 \(n % 3600 / 60)분"
  }
}

extension View {
  /// What goes on to the right fades there, until its end is reached.
  func fadesAhead() -> some View { modifier(FadesAhead()) }

  /// What scrolls under a bar fades out instead of being cut by a line.
  func fades(_ edge: VerticalEdge, _ length: CGFloat = 22, over ground: Color = Theme.paper) -> some View {
    background {
      VStack(spacing: 0) {
        if edge == .bottom { LinearGradient(colors: [ground.opacity(0), ground], startPoint: .top, endPoint: .bottom).frame(height: length).padding(.top, -length) }
        ground
        if edge == .top { LinearGradient(colors: [ground, ground.opacity(0)], startPoint: .top, endPoint: .bottom).frame(height: length).padding(.bottom, -length) }
      }
      .ignoresSafeArea(edges: edge == .top ? .top : .bottom)
      .allowsHitTesting(false)
    }
  }
}

private struct FadesAhead: ViewModifier {
  @State private var more = false

  func body(content: Content) -> some View {
    content
      .onScrollGeometryChange(for: Bool.self) { $0.contentSize.width - $0.contentOffset.x - $0.containerSize.width > 4 } action: { _, now in more = now }
      .mask {
        HStack(spacing: 0) {
          Rectangle()
          LinearGradient(colors: [.black, .black.opacity(more ? 0 : 1)], startPoint: .leading, endPoint: .trailing).frame(width: 36)
        }
      }
  }
}
