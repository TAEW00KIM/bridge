import ActivityKit
import Foundation
import Observation

/// Keeps the lock screen in step with the list while the app is open, and hands the Mac the token with which it goes on
/// when the app is not. Without a server that does the second it would stand still and tell what is no longer so: then
/// it is not offered at all.
@MainActor @Observable final class Live {
  static let shared = Live()
  private(set) var wanted = UserDefaults.standard.bool(forKey: "live")
  /// The Mac can bring it up to date.
  private(set) var served = false
  @ObservationIgnored private var client: BridgeClient?
  @ObservationIgnored private var state: BridgeWork.ContentState?
  @ObservationIgnored private var tokens: Task<Void, Never>?
  /// The one whose numbers are listened for, and the last of them.
  @ObservationIgnored private var watched: String?
  @ObservationIgnored private var number: String?
  /// The Mac has a number of this one, and can take it down.
  @ObservationIgnored private var heard = false
  /// Counts what is told, so that nothing is taken down for what was told before.
  @ObservationIgnored private var overs = 0
  @ObservationIgnored private var line: Task<Void, Never>?

  var allowed: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

  func refresh(_ client: BridgeClient) async {
    self.client = client
    guard let there = try? await client.liveServed(), client === self.client, !Push.shared.signingOff else { return }
    served = there
    await inTurn { [self] in
      guard served else { return await end() }
      await put()
      await tellNumber()
    }
  }

  func turn(_ on: Bool) async {
    wanted = on
    UserDefaults.standard.set(on, forKey: "live")
    if on { return apply() }
    let mac = client
    await inTurn { [self] in if !wanted { await end(); if let mac { _ = await Self.drop(mac) } } }
  }

  func tell(_ items: [BoardItem]) {
    let runs = items.filter { $0.thread.running && $0.pendingPermissions.isEmpty }, waits = items.count { !$0.pendingPermissions.isEmpty }
    let began = runs.compactMap { $0.thread.startedAt.flatMap(ServerDate.parse) }.min()
    let now = BridgeWork.ContentState(running: runs.count, waiting: waits, since: began?.timeIntervalSince1970)
    guard now != state else { return }
    state = now
    apply()
  }

  /// One after the other, each with what holds when its turn comes: what was turned off must not be begun again by one
  /// that still waited.
  private func inTurn(_ job: @escaping @MainActor () async -> Void) async {
    let before = line
    let now = Task { await before?.value; await job() }
    line = now
    await now.value
  }

  /// The app goes to the back: from here on the Mac tells it, and what the app knew is soon no longer so.
  func rest() {
    state = nil
    overs += 1
  }

  private func apply() {
    // Whatever waited to take it down goes by what was before.
    overs += 1
    Task { await inTurn { [self] in await put() } }
  }

  /// One that has ended still stands on the lock screen for a while, and takes nothing more.
  private var standing: Activity<BridgeWork>? { Activity<BridgeWork>.activities.first { $0.activityState == .active || $0.activityState == .stale } }

  private func put() async {
    guard wanted, served, allowed, let state else { return }
    let content = ActivityContent(state: state, staleDate: .now + 3600)
    if let standing {
      // Made for use from anywhere, only not marked so.
      nonisolated(unsafe) let one = standing
      // Nobody else could take it down when the app is shut now.
      if state.isOver, !heard {
        await one.end(content, dismissalPolicy: .after(.now + 120))
        return forget()
      }
      await one.update(content)
      watch(one)
      if state.isOver { endLater() }
    } else {
      forget()
      if !state.isOver, let one = try? Activity.request(attributes: BridgeWork(), content: content, pushType: .token) { watch(one) }
    }
  }

  /// When all is done it stays for two minutes: work that begins meanwhile goes on in the same one. The Mac does the same
  /// while the app is shut.
  private func endLater() {
    let mine = overs
    Task {
      try? await Task.sleep(for: .seconds(120))
      await inTurn { [self] in if mine == overs { await end() } }
    }
  }

  /// The number of this one; a new one can come while it stands.
  private func watch(_ one: Activity<BridgeWork>) {
    guard watched != one.id else { return }
    tokens?.cancel()
    // The one it has already; the others come as they change.
    number = one.pushToken.map(Self.said)
    heard = false
    watched = one.id
    tokens = Task { [weak self] in
      for await token in one.pushTokenUpdates {
        guard let self, !Task.isCancelled else { return }
        await inTurn { [self] in
          guard watched == one.id else { return }
          number = Self.said(token)
          await tellNumber()
        }
      }
    }
  }
  private static func said(_ token: Data) -> String { token.map { String(format: "%02x", $0) }.joined() }
  /// Also whenever the app is opened: the Mac may not have heard it the first time. The same one twice does no harm.
  private func tellNumber() async {
    guard wanted, let number, let client, standing?.id == watched else { return }
    if (try? await client.registerLive(number, Push.environment)) != nil { heard = true }
  }

  /// Another Mac, or this one has shut the phone out: what it told of is no longer this phone's to see.
  func leave() {
    let old = client
    client = nil
    state = nil
    served = false
    let was = wanted
    // In its turn: the one that begins for the next Mac must not be ended by this.
    Task { await inTurn { [self] in await end(); if was, let old { _ = await Self.drop(old) } } }
  }

  /// Before the key of this phone is thrown away, as Push.signOff: the Mac is told. What is on the lock screen goes when
  /// the phone is really taken away (`leave`), since the user can still stay. False when the Mac did not answer.
  func signOff(_ mac: BridgeClient, anyway: Bool) async -> Bool {
    client = nil
    let was = wanted, before = line
    let job = Task { await before?.value; return was && !anyway ? await Self.drop(mac) : true }
    line = Task { _ = await job.value }
    guard await job.value else { client = mac; return false }
    return true
  }
  /// The Mac was told, and the phone stays after all: a new one, with a new number for the Mac.
  func stay(_ mac: BridgeClient) {
    client = mac
    Task { await inTurn { [self] in await end() }; apply() }
  }
  /// Also done when the Mac no longer knows the phone, or not this at all.
  private static func drop(_ client: BridgeClient) async -> Bool {
    do { try await client.dropLive(); return true } catch BridgeError.unregistered { return true } catch BridgeError.server(404, _) { return true } catch { return false }
  }

  private func forget() {
    tokens?.cancel()
    tokens = nil
    watched = nil
    number = nil
    heard = false
  }

  private func end() async {
    forget()
    for one in Activity<BridgeWork>.activities { await one.end(nil, dismissalPolicy: .immediate) }
  }
}
