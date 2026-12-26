import ActivityKit
import SwiftUI
import WidgetKit

@main struct LiveWidgets: WidgetBundle { var body: some Widget { LiveWidget() } }

/// Nothing in it can be pressed but the whole, which opens the app: requests are answered there, after Face ID.
struct LiveWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: BridgeWork.self) { context in
      HStack(spacing: 12) {
        Sign(state: context.state, size: 26)
        VStack(alignment: .leading, spacing: 2) {
          Text(context.state.said).font(.headline)
          Under(state: context.state, stale: context.isStale)
        }
        Spacer(minLength: 0)
      }
      .padding(16).opacity(context.isStale ? 0.6 : 1)
      .activityBackgroundTint(nil)
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) { Sign(state: context.state, size: 24).padding(.leading, 4) }
        DynamicIslandExpandedRegion(.center) {
          VStack(alignment: .leading, spacing: 2) {
            Text(context.state.said).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
            Under(state: context.state, stale: context.isStale)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
      } compactLeading: { Sign(state: context.state, size: 16) } compactTrailing: {
        Text("\(context.state.waiting > 0 ? context.state.waiting : context.state.running)").monospacedDigit().foregroundStyle(context.state.waiting > 0 ? Color.orange : .primary)
      } minimal: { Sign(state: context.state, size: 16) }
    }
    .supplementalActivityFamilies([.small])
  }

  private struct Sign: View {
    let state: BridgeWork.ContentState
    let size: CGFloat
    var body: some View {
      Image(systemName: state.waiting > 0 ? "hand.raised.fill" : state.running > 0 ? "circle.dotted" : "checkmark")
        .font(.system(size: size * 0.8, weight: .semibold)).foregroundStyle(state.waiting > 0 ? Color.orange : .primary).frame(width: size, height: size)
        .accessibilityHidden(true)
    }
  }
  private struct Under: View {
    let state: BridgeWork.ContentState
    let stale: Bool
    var body: some View {
      Group {
        if stale { Text("맥의 소식이 끊겼습니다") }
        // Counted by the system: nothing has to be sent for it.
        else if let start = state.start, state.running > 0 { Text(timerInterval: start...Date.distantFuture, countsDown: false).monospacedDigit() }
        else { Text("브릿지") }
      }
      .font(.subheadline).foregroundStyle(.secondary)
    }
  }
}
