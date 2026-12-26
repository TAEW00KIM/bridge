import Foundation

/// What `git diff` tells, by file.
struct FileDiff: Equatable, Sendable, Identifiable {
  struct Line: Equatable, Sendable, Identifiable {
    enum Kind: Equatable, Sendable { case place, added, gone, same }
    let id: Int
    let kind: Kind
    let text: String
  }
  var path: String
  var lines: [Line] = []
  var added = 0
  var gone = 0
  /// The same file can be told twice: what is staged, and what was changed after that.
  let id: Int

  static func read(_ diff: String) -> [FileDiff] {
    var out: [FileDiff] = []
    var inHunk = false
    var n = 0
    for raw in diff.split(separator: "\n", omittingEmptySubsequences: false) {
      n += 1
      if raw.hasPrefix("diff --git ") {
        // "diff --git a/x b/x", or with quotes around a name that is not plain ASCII.
        let second = raw.range(of: raw.hasSuffix("\"") ? " \"b/" : " b/", options: .backwards).map { raw[raw.index(after: $0.lowerBound)...] } ?? raw.dropFirst(11)
        out.append(FileDiff(path: named(second), id: n))
        inHunk = false
        continue
      }
      guard !out.isEmpty else { continue }
      let at = out.count - 1
      if !inHunk, raw.hasPrefix("+++ "), !raw.hasSuffix("/dev/null") {
        // A name with blanks has a tab behind it here.
        out[at].path = named(raw.dropFirst(4))
      } else if raw.hasPrefix("@@") {
        inHunk = true
        // Behind the numbers stands the function it lies in.
        let place = raw.dropFirst(2).range(of: "@@").map { raw[$0.upperBound...].trimmingCharacters(in: .whitespaces) } ?? ""
        out[at].lines.append(Line(id: n, kind: .place, text: place))
      } else if inHunk, let first = raw.first {
        switch first {
        case "+": out[at].added += 1; out[at].lines.append(Line(id: n, kind: .added, text: String(raw.dropFirst())))
        case "-": out[at].gone += 1; out[at].lines.append(Line(id: n, kind: .gone, text: String(raw.dropFirst())))
        case " ": out[at].lines.append(Line(id: n, kind: .same, text: String(raw.dropFirst())))
        default: break
        }
      }
    }
    return out
  }

  /// Files that `git status --short` names and the diff does not: new ones. The lines have lost their blanks at the ends.
  static func others(_ status: [String], beside files: [FileDiff]) -> [String] {
    let known = Set(files.map(\.path))
    return status.compactMap { line in
      guard let gap = line.firstIndex(of: " ") else { return nil }
      var name = line[gap...].drop { $0 == " " }
      if line.first == "R" || line.first == "C", let to = name.range(of: " -> ", options: .backwards) { name = name[to.upperBound...] }
      let path = unquoted(name)
      return known.contains(path) ? nil : path
    }
  }

  private static func named(_ raw: Substring) -> String {
    let name = unquoted(raw.hasSuffix("\t") ? raw.dropLast() : raw)
    return name.hasPrefix("b/") ? String(name.dropFirst(2)) : name
  }

  /// git writes "\355\231\230" for the bytes of a name that is not plain ASCII.
  static func unquoted(_ raw: Substring) -> String {
    guard raw.count >= 2, raw.hasPrefix("\""), raw.hasSuffix("\"") else { return String(raw) }
    let from = Array(raw.dropFirst().dropLast().utf8)
    var out: [UInt8] = []
    var i = 0
    while i < from.count {
      guard from[i] == UInt8(ascii: "\\"), i + 1 < from.count else { out.append(from[i]); i += 1; continue }
      let next = from[i + 1]
      if (48...55).contains(next), i + 3 < from.count, let byte = UInt8(String(decoding: from[(i + 1)...(i + 3)], as: UTF8.self), radix: 8) {
        out.append(byte)
        i += 4
      } else {
        out.append(next == UInt8(ascii: "t") ? 9 : next == UInt8(ascii: "n") ? 10 : next)
        i += 2
      }
    }
    return String(decoding: out, as: UTF8.self)
  }
}
