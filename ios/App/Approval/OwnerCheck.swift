import Foundation
import LocalAuthentication

/// Shows that the owner of the phone has just confirmed one particular answer. Only `OwnerCheck` can make one, and
/// `BridgeClient.allow` takes nothing else: no other code of the app can let an agent go on.
struct OwnerProof: Sendable {
  let askID: String
  let optionID: String
  fileprivate init(askID: String, optionID: String) {
    self.askID = askID
    self.optionID = optionID
  }
}

/// The same for letting a session or a bot go further without asking.
struct WiderProof: Sendable {
  enum Whose: Equatable, Sendable { case session(String), bot(String) }
  let whose: Whose
  let mode: PermMode
  fileprivate init(whose: Whose, mode: PermMode) {
    self.whose = whose
    self.mode = mode
  }
}

enum OwnerCheck {
  enum Outcome: Sendable { case confirmed(OwnerProof), cancelled, unavailable(String) }

  /// Face ID, or the phone's passcode where Face ID does not work, as on the Mac. Asked anew for every approval.
  static func confirm(_ ask: Ask, option: Ask.Option) async -> Outcome {
    switch await look("\(option.onlyOnce ? "이번만 허용" : option.said): \(ask.title)") {
    case .same: .confirmed(OwnerProof(askID: ask.id, optionID: option.optionId))
    case .cancelled: .cancelled
    case .impossible: .unavailable("이 iPhone에 암호가 없어 승인을 보낼 수 없습니다. 설정에서 암호를 켜 주세요.")
    }
  }

  enum Wider: Sendable { case confirmed(WiderProof), cancelled, unavailable(String) }
  static func confirm(_ mode: PermMode, for whose: WiderProof.Whose, named name: String) async -> Wider {
    switch await look("권한 방식을 \(mode.name)로 바꾸기: \(name)") {
    case .same: .confirmed(WiderProof(whose: whose, mode: mode))
    case .cancelled: .cancelled
    case .impossible: .unavailable("이 iPhone에 암호가 없어 권한 방식을 바꿀 수 없습니다. 설정에서 암호를 켜 주세요.")
    }
  }

  private enum Seen { case same, cancelled, impossible }
  private static func look(_ why: String) async -> Seen {
    let context = LAContext()
    context.touchIDAuthenticationAllowableReuseDuration = 0
    var problem: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else { return .impossible }
    return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: why)) == true ? .same : .cancelled
  }
}
