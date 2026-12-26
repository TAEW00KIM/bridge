import Foundation

/// Address of a Bridge. The key goes there with every request, so only a Mac of the tailnet over https is taken.
struct BridgeAddress: Codable, Equatable, Sendable {
  let url: URL

  init?(_ typed: String) {
    var text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
    if !text.contains("://") { text = "https://" + text }
    guard let c = URLComponents(string: text), let host = c.host?.lowercased(), c.user == nil, c.password == nil else { return nil }
    #if DEBUG
      if c.scheme == "http", host == "127.0.0.1", let port = c.port, let url = URL(string: "http://127.0.0.1:\(port)") {
        self.url = url
        return
      }
    #endif
    guard c.scheme == "https", host.hasSuffix(".ts.net"), host.split(separator: ".").count >= 4 else { return nil }
    guard let url = URL(string: "https://\(host):\(c.port ?? 4174)") else { return nil }
    self.url = url
  }

  var host: String { url.host() ?? "" }
  /// The Mac's name in the tailnet.
  var shortName: String { host.split(separator: ".").first.map(String.init) ?? host }
}
