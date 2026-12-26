import Foundation

/// Finds as the Mac does (src/utils/fuzzyGo.ts): change both together. "ㅎㅂㄱㅊ" finds "환불 규칙".
enum Finder {
  private static let initials = Array("ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ")
  private static let dropped = Set("-_./:,()[]{}")

  static func matches(_ words: String, _ text: String) -> Bool {
    let q = words.trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping.lowercased()
    guard !q.isEmpty else { return true }
    let whole = text.precomposedStringWithCanonicalMapping
    let c = whole.lowercased()
    if c.contains(q) { return true }
    let tight = q.filter { !$0.isWhitespace && !dropped.contains($0) }, all = c.filter { !$0.isWhitespace && !dropped.contains($0) }
    if !tight.isEmpty, all.contains(tight) { return true }
    let parts = q.split(whereSeparator: \.isWhitespace)
    if parts.count > 1, parts.allSatisfy({ c.contains($0) }) { return true }
    let bare = q.filter { !$0.isWhitespace }
    if bare.allSatisfy(initials.contains), initialsOf(whole).contains(bare) { return true }
    return !tight.isEmpty && inOrder(tight, all)
  }

  static func initialsOf(_ text: String) -> String {
    String(text.unicodeScalars.compactMap { u -> Character? in
      if (0xAC00...0xD7A3).contains(u.value) { return initials[Int(u.value - 0xAC00) / 588] }
      return initials.contains(Character(u)) ? Character(u) : nil
    })
  }

  private static func inOrder(_ needle: String, _ text: String) -> Bool {
    var rest = needle[...]
    for ch in text where ch == rest.first { rest = rest.dropFirst() }
    return rest.isEmpty
  }
}
