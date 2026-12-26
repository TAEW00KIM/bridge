import Foundation
import Security

/// The secret this phone was given when the Mac let it in (docs/devices.md). It counts only from this phone: the server
/// ties it to the phone's id in the tailnet. Kept in the Keychain, on this phone only, readable while it is unlocked.
struct DeviceKey: Codable, Equatable, Sendable {
  /// Name of the cookie, which carries the id of the server.
  var name: String
  var secret: String
  var header: String { "\(name)=\(secret)" }
}

/// The app and its share sheet read the same one. The server renews a secret by giving the same again, so neither can
/// shut the other out. Every query names its group: without it a deletion would reach into both.
enum KeyStore {
  private static let service = "com.twkk0.bridge.phone.device"
  /// Nil in a build without the group (the entitlements of a test can lack it): then everything stays with the app.
  private static let shared = Bundle.main.object(forInfoDictionaryKey: "KeyGroup") as? String
  /// Where the app kept it before there was a share sheet.
  private static let own = Bundle.main.object(forInfoDictionaryKey: "OwnKeyGroup") as? String

  private static func query(_ host: String, _ group: String?) -> [String: Any] {
    var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: host]
    if let group { q[kSecAttrAccessGroup as String] = group }
    return q
  }

  private static func read(_ host: String, _ group: String?) -> DeviceKey? {
    var q = query(host, group)
    q[kSecReturnData as String] = true
    var out: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
    return try? JSONDecoder().decode(DeviceKey.self, from: data)
  }
  private static func write(_ key: DeviceKey, _ host: String, _ group: String?) -> Bool {
    guard let data = try? JSONEncoder().encode(key) else { return false }
    let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
    let status = SecItemUpdate(query(host, group) as CFDictionary, attrs as CFDictionary)
    if status == errSecItemNotFound { return SecItemAdd(query(host, group).merging(attrs) { $1 } as CFDictionary, nil) == errSecSuccess }
    return status == errSecSuccess
  }

  /// One that still lies in the old place is moved. It is deleted there only when it was read back from the new one.
  static func load(host: String) -> DeviceKey? {
    guard let shared else { return read(host, nil) }
    if let key = read(host, shared) {
      if let own { SecItemDelete(query(host, own) as CFDictionary) }
      return key
    }
    guard let own, let key = read(host, own) else { return nil }
    if write(key, host, shared), read(host, shared) == key { SecItemDelete(query(host, own) as CFDictionary) }
    return key
  }

  @discardableResult
  static func save(_ key: DeviceKey, host: String) -> Bool {
    guard let shared else { return write(key, host, nil) }
    guard write(key, host, shared) else {
      // An older one left there would be read before this. But only when this one is kept: while the phone is locked
      // nothing can be written, and the old one is all there is.
      guard let own, write(key, host, own) else { return false }
      SecItemDelete(query(host, shared) as CFDictionary)
      return true
    }
    if let own { SecItemDelete(query(host, own) as CFDictionary) }
    return true
  }

  static func remove(host: String) {
    for group in [shared, own].compactMap(\.self) { SecItemDelete(query(host, group) as CFDictionary) }
    if shared == nil { SecItemDelete(query(host, nil) as CFDictionary) }
  }
}
