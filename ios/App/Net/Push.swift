import Observation
import SwiftUI
import UserNotifications

/// Notifications through Apple. The Mac sends set words and the number of a session, never what it says; the contract is
/// kept with the server (server/, "/api/push/app").
@MainActor @Observable
final class Push: NSObject {
  static let shared = Push()

  enum Server: Equatable { case unknown, old, notConnected, ready }
  private(set) var server = Server.unknown
  /// What the user has set, kept by the phone.
  private(set) var wanted = UserDefaults.standard.bool(forKey: "push")
  /// Turned off in the settings of the phone.
  private(set) var denied = false
  private(set) var problem = ""
  /// The session of a notification that was touched, until it is open.
  var touched: Touched?
  struct Touched: Equatable { let id = UUID(); let session: String? }
  /// The session on the screen: about that one nothing sounds.
  @ObservationIgnored var seen: () -> String? = { nil }

  /// The Mac has this phone's number: from then on a test can be sent.
  private(set) var registered = false

  @ObservationIgnored private var client: BridgeClient?
  /// What goes to the Mac goes one after the other: a "no" must not be overtaken by the "yes" before it.
  @ObservationIgnored private var last: Task<Void, Never>?
  @ObservationIgnored private var leaving: Task<Void, Never>?
  /// The phone is being taken away from the Mac: nothing is registered there anew.
  @ObservationIgnored private(set) var signingOff = false
  func signsOff() { signingOff = true }
  func signedOff() { signingOff = false }
  /// The Mac that was left and is being told so just now.
  @ObservationIgnored private var telling: (mac: String, done: Task<Bool, Never>)?
  /// The Macs that still send to this phone and should not.
  private var owed: [String] {
    get { UserDefaults.standard.stringArray(forKey: "pushOwed") ?? [] }
    set { UserDefaults.standard.set(newValue, forKey: "pushOwed") }
  }
  #if DEBUG
    static let environment = "sandbox"
  #else
    static let environment = "production"
  #endif

  /// Whenever the app comes to the front or the Mac is there again. The token can change, and the Mac may have dropped it.
  func refresh(_ client: BridgeClient) async {
    guard !signingOff else { return }
    if self.client?.address != client.address { server = .unknown; registered = false }
    self.client = client
    payOthers()
    let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    denied = status == .denied
    // The wish came with a backup to a phone that was never asked.
    if status == .notDetermined, wanted { set(false) }
    if wanted, denied { owe(client) }
    await pay(client)
    do {
      let now = try await client.pushState()
      guard client === self.client else { return }
      server = now.available ? .ready : .notConnected
      registered = now.registered && wanted
    } catch BridgeError.server(404, _) { if client === self.client { server = .old } } catch { return }
    if wanted, !denied, server == .ready { UIApplication.shared.registerForRemoteNotifications() }
  }

  func turn(_ on: Bool) async {
    problem = ""
    guard on else {
      set(false)
      registered = false
      guard let client else { return }
      owe(client)
      return await pay(client)
    }
    let asked = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
    guard asked == true else { denied = true; return }
    denied = false
    set(true)
    UIApplication.shared.registerForRemoteNotifications()
  }

  /// A notification does not say which Mac it is from: only one may send. Until the next one has let this phone in,
  /// a token that comes goes nowhere.
  func leave(_ old: BridgeClient) {
    client = nil
    server = .unknown
    registered = false
    guard wanted, old.hasKey else { return }
    owe(old)
    payOthers()
  }

  /// Before the key of this phone is thrown away: without it the Mac cannot be told any more. False when the Mac did not
  /// answer; `anyway` goes on all the same, and then iOS lets nothing through that still comes. Until `signedOff`, when
  /// the key is gone, nothing registers again.
  func signOff(_ mac: BridgeClient, anyway: Bool) async -> Bool {
    let name = mac.address.url.absoluteString
    signingOff = true
    client = nil
    let before = last
    let job = Task { [self] in
      await before?.value
      return wanted || owed.contains(name) ? anyway ? false : await Self.drop(mac) : true
    }
    last = Task { _ = await job.value }
    let told = await job.value
    guard told || anyway else { client = mac; signingOff = false; return false }
    // The Mac still has the number of this phone: it is not opened again for another one without the user.
    if !told { set(false) }
    server = .unknown
    registered = false
    owed.removeAll { $0 == name }
    UIApplication.shared.unregisterForRemoteNotifications()
    UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    return true
  }

  private func set(_ on: Bool) {
    wanted = on
    UserDefaults.standard.set(on, forKey: "push")
  }

  private func owe(_ client: BridgeClient) {
    let mac = client.address.url.absoluteString
    if !owed.contains(mac) { owed.append(mac) }
  }

  private func pay(_ client: BridgeClient) async {
    let mac = client.address.url.absoluteString
    guard owed.contains(mac) else { return }
    await inTurn { [self] in if owed.contains(mac), await Self.drop(client) { owed.removeAll { $0 == mac } } }
  }
  /// Beside everything else: a Mac that was left can be off for good, and the new one does not wait for it.
  private func payOthers() {
    guard leaving == nil else { return }
    var tried: Set<String> = []
    // Read anew each time: another one can be left meanwhile.
    func next() -> String? { owed.first { $0 != client?.address.url.absoluteString && !tried.contains($0) } }
    guard next() != nil else { return }
    leaving = Task {
      while let mac = next() {
        tried.insert(mac)
        let job = Task { if let address = BridgeAddress(mac) { await Self.drop(BridgeClient(address)) } else { true } }
        telling = (mac, job)
        let gone = await job.value
        if gone { owed.removeAll { $0 == mac } }
        telling = nil
      }
      leaving = nil
    }
  }
  /// Also done when the Mac no longer knows the phone, or not this at all: then it sends nothing either.
  private static func drop(_ client: BridgeClient) async -> Bool {
    do { try await client.dropPush(); return true } catch BridgeError.unregistered { return true } catch BridgeError.server(404, _) { return true } catch { return false }
  }

  private func inTurn(_ job: @escaping @MainActor () async -> Void) async {
    let before = last
    let now = Task { await before?.value; await job() }
    last = now
    await now.value
  }

  func got(_ token: Data) {
    let hex = token.map { String(format: "%02x", $0) }.joined()
    Task {
      await inTurn { [self] in
        // iOS gives a token also when notifications are turned off, and then nothing would arrive.
        denied = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .denied
        // Back at a Mac that is just being told to stop: that must not come after this.
        if let telling, telling.mac == client?.address.url.absoluteString { _ = await telling.done.value }
        guard wanted, !denied, server == .ready, let client else { return }
        // Before it is sent: turned off after this, it is owed again.
        owed.removeAll { $0 == client.address.url.absoluteString }
        do {
          try await client.registerPush(hex, Self.environment)
          guard client === self.client else { return }
          registered = wanted
          problem = ""
        } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      }
    }
  }
  func gotNone() {
    registered = false
    problem = "애플에서 알림 번호를 받지 못했습니다. 앱을 다시 열면 다시 받아 봅니다."
  }

  func test() async -> String {
    guard let client else { return BridgeError.unreachable.text }
    do {
      return switch try await client.testPush() {
      case "sent": "보냈습니다. 곧 알림이 옵니다."
      case "gone": "이 폰의 등록이 지워졌습니다. 알림을 껐다가 다시 켜 주세요."
      default: "보내지 못했습니다. 잠시 뒤에 다시 해 주세요."
      }
    } catch { return (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
  }

  /// What was told about a session is over when it is looked at.
  static func clear(_ session: String) {
    let center = UNUserNotificationCenter.current()
    Task {
      let old = await center.deliveredNotifications().filter { Self.session(of: $0.request.content.userInfo) == session }.map(\.request.identifier)
      if !old.isEmpty { center.removeDeliveredNotifications(withIdentifiers: old) }
    }
  }

  nonisolated static func session(of info: [AnyHashable: Any]) -> String? { info["threadId"] as? String }
}

extension Push: @preconcurrency UNUserNotificationCenterDelegate {
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
    let about = Self.session(of: notification.request.content.userInfo)
    return about != nil && about == seen() ? [] : [.banner, .sound, .list]
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
    touched = Touched(session: Self.session(of: response.notification.request.content.userInfo))
  }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
  // Before the launch has ended, or the touch that started the app is not told.
  func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    UNUserNotificationCenter.current().delegate = Push.shared
    return true
  }
  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { Push.shared.got(token) }
  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) { Push.shared.gotNone() }
}
