import Foundation

/// What the app and its share sheet both know: where the Mac is, and which session was looked at last. No names, no words.
enum Common {
  static let group = "group.com.twkk0.bridge"
  // Of the standard ones too when the group cannot be reached: then only the app sees it.
  nonisolated(unsafe) static let defaults = UserDefaults(suiteName: group) ?? .standard
  static var address: String? {
    get { defaults.string(forKey: "address") }
    set { defaults.set(newValue, forKey: "address") }
  }
  static var lastSession: String? {
    get { defaults.string(forKey: "lastSession") }
    set { defaults.set(newValue, forKey: "lastSession") }
  }
}
