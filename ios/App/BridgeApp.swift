import SwiftUI

@main
struct BridgeApp: App {
  @UIApplicationDelegateAdaptor private var delegate: AppDelegate
  @State private var store = BridgeStore()
  @Environment(\.scenePhase) private var phase

  var body: some Scene {
    WindowGroup {
      RootView()
        .environment(store)
        .tint(Theme.ink)
        .background(Theme.paper)
        .onAppear { dress() }
        .onChange(of: phase, initial: true) { _, now in
          // Connections do not survive the background. They are ended on purpose and joined again, so that nothing on
          // the screen passes for current while it is not.
          if now == .active {
            dress()
            store.open()
            refreshPush()
            if let seen = store.opened { Push.clear(seen) }
          } else if now == .background { store.close(); Live.shared.rest() }
        }
        // Let in just now, or by another Mac.
        .onChange(of: store.access) { _, _ in refreshPush() }
        // The Mac could not be reached when the app came up, and now it can.
        .onChange(of: store.problem == nil) { _, well in if well, phase == .active { refreshPush() } }
        #if DEBUG
          .onAppear { FrameLog.start() }
        #endif
    }
  }

  /// What belongs to the window itself, when there is one.
  private func dress() {
    Look.wear()
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes { for window in scene.windows { KeyboardAway.attach(to: window) } }
  }

  private func refreshPush() {
    guard !Push.shared.signingOff else { return }
    if let client = store.client, store.access == .open { Task { await Push.shared.refresh(client); await Live.shared.refresh(client) } }
  }
}

struct RootView: View {
  @Environment(BridgeStore.self) private var store

  var body: some View {
    switch store.access {
    case .noAddress: AddressView()
    case .unregistered: RegisterView()
    case .open: TalkView()
    }
  }
}
