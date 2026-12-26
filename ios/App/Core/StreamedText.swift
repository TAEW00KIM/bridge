import Foundation

/// The answer of a running turn. Every piece says where it ends, so a piece the snapshot already had is dropped and a
/// missing one is noticed.
struct StreamedText: Equatable, Sendable {
  private(set) var text: String
  private(set) var length: Int
  /// UTF-8 offset up to which it is on the screen. Pieces come in lumps; they are let out evenly.
  private var out: Int

  init(_ text: String) {
    self.text = text
    length = text.utf16.count
    out = text.utf8.count
  }

  var shown: String { out >= text.utf8.count ? text : String(text[..<text.utf8.index(text.startIndex, offsetBy: out)]) }
  var behind: Bool { out < text.utf8.count }

  /// Lets out a share of what waits, so that it never falls far behind: the more has come, the faster it goes.
  mutating func letOut(_ share: Double) {
    let from = text.utf8.index(text.startIndex, offsetBy: out)
    let waiting = text[from...].count
    let step = max(2, Int((Double(waiting) * share).rounded(.up)))
    out = text.utf8.distance(from: text.startIndex, to: text.index(from, offsetBy: step, limitedBy: text.endIndex) ?? text.endIndex)
  }

  enum Fit: Equatable, Sendable { case added, known, gap }

  mutating func add(_ piece: String, end: Int?) -> Fit {
    let size = piece.utf16.count
    guard let end else {
      text += piece
      length += size
      return .added
    }
    if end <= length { return .known }
    let start = end - size
    if start > length { return .gap }
    let units = Array(piece.utf16.dropFirst(length - start))
    text += String(decoding: units, as: UTF16.self)
    length = end
    return .added
  }
}

/// Parses an answer while it grows. What lies before the last safe blank line cannot change any more and is parsed once.
struct GrowingMarkdown: Sendable {
  private var settled: [MDBlock] = []
  /// UTF-8 offset up to which `settled` reaches.
  private var settledTo = 0
  private var source = ""

  mutating func update(_ text: String) -> [MDBlock] {
    if !text.utf8.starts(with: source.utf8.prefix(settledTo)) || text.utf8.count < settledTo {
      settled = []
      settledTo = 0
    }
    source = text
    let tail = String(decoding: text.utf8.dropFirst(settledTo), as: UTF8.self)
    if let cut = Self.safeCut(tail) {
      settled += Markdown.blocks(String(decoding: tail.utf8.prefix(cut), as: UTF8.self))
      settledTo += cut
      return settled + Markdown.blocks(String(decoding: tail.utf8.dropFirst(cut), as: UTF8.self))
    }
    return settled + Markdown.blocks(tail)
  }

  /// UTF-8 offset after the last blank line outside a fence that is followed by the start of an ordinary paragraph, a
  /// heading or a fence. Lists go on after a blank line, so nothing is cut in front of an item or an indented line.
  static func safeCut(_ text: String) -> Int? {
    var fence: String?
    var offset = 0
    var afterBlank = false
    var cut: Int?
    let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
    for (i, line) in lines.enumerated() {
      let bare = line.trimmingCharacters(in: .whitespaces)
      let last = i == lines.count - 1
      if let open = fence {
        if bare.hasPrefix(open) { fence = nil }
        afterBlank = false
      } else if bare.isEmpty {
        afterBlank = true
      } else {
        // The last line may still turn into something else ("1" into "1. ").
        if afterBlank, !last, offset > 0, startsFresh(line) { cut = offset }
        afterBlank = false
        if bare.hasPrefix("```") || bare.hasPrefix("~~~") { fence = String(bare.prefix(3)) }
      }
      offset += line.utf8.count + 1
    }
    return cut
  }

  private static func startsFresh(_ line: Substring) -> Bool {
    guard let first = line.first, !first.isWhitespace else { return false }
    return !first.isNumber && !"-*+>|".contains(first)
  }
}
