import Foundation

/// The part of the Mac's settings that is also set from here (server/settings.ts). All of it holds for the Mac too.
struct MacSettings: Decodable, Equatable, Sendable {
  struct General: Decodable, Equatable, Sendable { var defaultProvider: String; var busySendMode: BusyMode }
  struct Models: Decodable, Equatable, Sendable {
    var claude: String, agy: String, codex: String
    subscript(_ cli: String) -> String? {
      get { switch cli { case "claude": claude; case "agy": agy; case "codex": codex; default: nil } }
      set {
        guard let newValue else { return }
        switch cli { case "claude": claude = newValue; case "agy": agy = newValue; case "codex": codex = newValue; default: break }
      }
    }
  }
  struct Notify: Decodable, Equatable, Sendable { var events: [String: Bool]; var doneMinSeconds: Double }
  var general: General
  var models: Models
  var notify: Notify

  /// The newest one there is, whichever that will be.
  static let auto = "auto"

  /// One thing that is set. Only this goes to the Mac: what was changed there meanwhile stays.
  enum Change: Equatable, Sendable {
    case busy(BusyMode)
    case model(String, of: String)
    case event(String, Bool)
    case doneAfter(Double)
  }

  func with(_ change: Change) -> MacSettings {
    var next = self
    switch change {
    case .busy(let mode): next.general.busySendMode = mode
    case .model(let model, let cli): next.general.defaultProvider = cli; next.models[cli] = model
    case .event(let name, let on): next.notify.events[name] = on
    case .doneAfter(let seconds): next.notify.doneMinSeconds = seconds
    }
    return next
  }
  /// The Mac drops a value it does not take and says nothing about it.
  func has(_ change: Change) -> Bool { with(change) == self }
}

extension MacSettings.Change: Encodable {
  private struct Name: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ s: String) { stringValue = s }
    init?(stringValue: String) { self.init(stringValue) }
    init?(intValue: Int) { nil }
  }
  func encode(to encoder: any Encoder) throws {
    var all = encoder.container(keyedBy: Name.self)
    switch self {
    case .busy(let mode): try all.encode(["busySendMode": mode.rawValue], forKey: Name("general"))
    case .model(let model, let cli):
      try all.encode(["defaultProvider": cli], forKey: Name("general"))
      try all.encode([cli: model], forKey: Name("models"))
    case .event(let name, let on): try all.encode(["events": [name: on]], forKey: Name("notify"))
    case .doneAfter(let seconds): try all.encode(["doneMinSeconds": seconds], forKey: Name("notify"))
    }
  }
}

/// What the Mac tells of itself. An older one leaves some of it out.
struct MacAbout: Decodable, Equatable, Sendable {
  var version: String?
  var commit: String?
}
