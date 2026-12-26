import Foundation

// Small markdown parser: headings, lists, emphasis,
// code, links, tables, quotes and rules. An unclosed fence or emphasis stays as it is while the text arrives.

struct MDListItem: Equatable, Sendable {
  var depth: Int
  var marker: String
  var text: AttributedString
}

enum MDAlign: Equatable, Sendable { case leading, center, trailing }

struct MDTable: Equatable, Sendable {
  var header: [AttributedString]
  var rows: [[AttributedString]]
  var aligns: [MDAlign]
}

enum MDBlock: Equatable, Sendable {
  case paragraph(AttributedString)
  case heading(Int, AttributedString)
  case list([MDListItem])
  case code(language: String?, text: String)
  case quote([MDBlock])
  case table(MDTable)
  case rule
  /// A line of its own with a picture that lies on the Mac.
  case picture(path: String, label: String)
}

enum Markdown {
  static func blocks(_ source: String) -> [MDBlock] {
    let text = source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    var lines = text.components(separatedBy: "\n")
    while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
    return parseBlocks(lines)
  }

  // MARK: 블록

  private static func parseBlocks(_ lines: [String]) -> [MDBlock] {
    var out: [MDBlock] = []
    var para: [String] = []
    var i = 0
    let n = lines.count

    func flush() {
      if !para.isEmpty {
        out.append(.paragraph(inline(para.joined(separator: "\n"))))
        para = []
      }
    }

    while i < n {
      let line = lines[i]
      let t = line.trimmingCharacters(in: .whitespaces)
      if t.isEmpty { flush(); i += 1; continue }

      if t.hasPrefix("```") || t.hasPrefix("~~~") {
        flush()
        let marker = String(t.prefix(3))
        let lang = t.dropFirst(3).trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init)
        var body: [String] = []
        i += 1
        while i < n, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(marker) {
          body.append(lines[i])
          i += 1
        }
        i += 1  // 닫는 줄(없으면 끝까지가 코드)
        out.append(.code(language: (lang?.isEmpty ?? true) ? nil : lang, text: body.joined(separator: "\n")))
        continue
      }

      if let (level, text) = heading(t) {
        flush()
        out.append(.heading(level, inline(text)))
        i += 1
        continue
      }

      if let picture = picture(t) { flush(); out.append(picture); i += 1; continue }

      if isRule(t) { flush(); out.append(.rule); i += 1; continue }

      if t.hasPrefix(">") {
        flush()
        var inner: [String] = []
        while i < n {
          let tt = lines[i].trimmingCharacters(in: .whitespaces)
          guard tt.hasPrefix(">") else { break }
          var rest = String(tt.dropFirst())
          if rest.hasPrefix(" ") { rest.removeFirst() }
          inner.append(rest)
          i += 1
        }
        out.append(.quote(parseBlocks(inner)))
        continue
      }

      if t.contains("|"), i + 1 < n, isTableSeparator(lines[i + 1]) {
        flush()
        let header = splitRow(t)
        let aligns = splitRow(lines[i + 1].trimmingCharacters(in: .whitespaces)).map(align)
        i += 2
        var rows: [[AttributedString]] = []
        while i < n {
          let rt = lines[i].trimmingCharacters(in: .whitespaces)
          guard !rt.isEmpty, rt.contains("|") else { break }
          var cells = splitRow(rt).map { inline($0) }
          while cells.count < header.count { cells.append(AttributedString()) }
          rows.append(Array(cells.prefix(max(header.count, 1))))
          i += 1
        }
        out.append(.table(MDTable(header: header.map { inline($0) }, rows: rows, aligns: header.indices.map { $0 < aligns.count ? aligns[$0] : .leading })))
        continue
      }

      if listItem(line) != nil {
        flush()
        var raw: [(indent: Int, marker: String, text: String)] = []
        while i < n {
          let l = lines[i]
          if l.trimmingCharacters(in: .whitespaces).isEmpty {
            // 빈 줄 하나 뒤에도 목록이 이어지면 한 목록으로 본다
            if i + 1 < n, listItem(lines[i + 1]) != nil { i += 1; continue }
            break
          }
          if let it = listItem(l), !isRule(l.trimmingCharacters(in: .whitespaces)) {
            // 같은 들여쓰기에서 글머리 기호와 번호가 바뀌면 다른 목록이다
            if let f = raw.first, it.indent <= f.indent, it.marker.hasSuffix(".") != f.marker.hasSuffix(".") { break }
            raw.append(it)
            i += 1
          } else if !raw.isEmpty, indentWidth(l) >= 2 {
            raw[raw.count - 1].text += "\n" + l.trimmingCharacters(in: .whitespaces)
            i += 1
          } else {
            break
          }
        }
        var stack: [Int] = []
        var items: [MDListItem] = []
        for r in raw {
          while let l = stack.last, l > r.indent { stack.removeLast() }
          if stack.last == nil || stack.last! < r.indent { stack.append(r.indent) }
          items.append(MDListItem(depth: stack.count - 1, marker: r.marker, text: inline(r.text)))
        }
        out.append(.list(items))
        continue
      }

      para.append(line)
      i += 1
    }
    flush()
    return out
  }

  private static func heading(_ t: String) -> (Int, String)? {
    var level = 0
    for ch in t { if ch == "#" { level += 1 } else { break } }
    guard (1...6).contains(level) else { return nil }
    let rest = t.dropFirst(level)
    guard rest.isEmpty || rest.hasPrefix(" ") else { return nil }
    var text = rest.trimmingCharacters(in: .whitespaces)
    while text.hasSuffix("#") { text.removeLast() }
    return (level, text.trimmingCharacters(in: .whitespaces))
  }

  private static func picture(_ t: String) -> MDBlock? {
    guard t.hasPrefix("!["), t.hasSuffix(")"), let mid = t.range(of: "](") else { return nil }
    let path = String(t[mid.upperBound..<t.index(before: t.endIndex)]).trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
    guard path.hasPrefix("/") || path.hasPrefix("~/"), FileKind.isImage(path) else { return nil }
    return .picture(path: path.removingPercentEncoding ?? path, label: String(t[t.index(t.startIndex, offsetBy: 2)..<mid.lowerBound]))
  }

  private static func isRule(_ t: String) -> Bool {
    let s = t.filter { $0 != " " }
    guard s.count >= 3, let f = s.first, "-*_".contains(f) else { return false }
    return s.allSatisfy { $0 == f }
  }

  private static func indentWidth(_ line: String) -> Int {
    var w = 0
    for ch in line {
      if ch == " " { w += 1 } else if ch == "\t" { w += 4 } else { break }
    }
    return w
  }

  /// 목록 줄이면 (들여쓰기, 표시할 기호, 글)
  private static func listItem(_ line: String) -> (indent: Int, marker: String, text: String)? {
    let indent = indentWidth(line)
    let t = line.trimmingCharacters(in: .whitespaces)
    guard let f = t.first else { return nil }
    if "-*+".contains(f), t.count >= 2, t[t.index(after: t.startIndex)] == " " {
      var rest = String(t.dropFirst(2)).trimmingCharacters(in: .whitespaces)
      var marker = "•"
      if rest.hasPrefix("[ ] ") || rest == "[ ]" { marker = "☐"; rest = String(rest.dropFirst(3)).trimmingCharacters(in: .whitespaces) }
      else if rest.hasPrefix("[x] ") || rest.hasPrefix("[X] ") { marker = "☑"; rest = String(rest.dropFirst(3)).trimmingCharacters(in: .whitespaces) }
      return (indent, marker, rest)
    }
    let digits = t.prefix { $0.isNumber && $0.isASCII }
    if !digits.isEmpty, digits.count <= 9 {
      let after = t.dropFirst(digits.count)
      if let d = after.first, d == "." || d == ")", after.dropFirst().first == " " {
        return (indent, "\(digits).", String(after.dropFirst(2)).trimmingCharacters(in: .whitespaces))
      }
    }
    return nil
  }

  private static func splitRow(_ row: String) -> [String] {
    var t = row.trimmingCharacters(in: .whitespaces)
    if t.hasPrefix("|") { t.removeFirst() }
    if t.hasSuffix("|"), !t.hasSuffix("\\|") { t.removeLast() }
    var cells: [String] = []
    var cur = ""
    var escaped = false
    for ch in t {
      if escaped { cur.append(ch); escaped = false; continue }
      if ch == "\\" { escaped = true; continue }
      if ch == "|" { cells.append(cur.trimmingCharacters(in: .whitespaces)); cur = ""; continue }
      cur.append(ch)
    }
    cells.append(cur.trimmingCharacters(in: .whitespaces))
    return cells
  }

  private static func isTableSeparator(_ line: String) -> Bool {
    let t = line.trimmingCharacters(in: .whitespaces)
    guard t.contains("-"), t.contains("|") || t.hasPrefix(":") else { return false }
    let cells = splitRow(t)
    return !cells.isEmpty && cells.allSatisfy { c in
      let core = c.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
      return !core.isEmpty && core.allSatisfy { $0 == "-" }
    }
  }

  private static func align(_ cell: String) -> MDAlign {
    let l = cell.hasPrefix(":"), r = cell.hasSuffix(":")
    return l && r ? .center : r ? .trailing : .leading
  }

  // MARK: 인라인

  /// 한 문단의 글을 속성 글자로. 닫히지 않은 표시는 글자 그대로 둔다
  static func inline(_ s: String) -> AttributedString {
    parse(Array(s), intent: [], link: nil)
  }

  private static func isWord(_ c: Character?) -> Bool {
    guard let c else { return false }
    return c.isLetter || c.isNumber
  }

  // MARK: Where a mark may begin and end

  /// CommonMark lets `**` close after punctuation only when no letter follows. Korean puts a particle there, so `"가"**라`
  /// may close as well, and `는**"` may open. The same rules as in the web app (src/utils/koreanEmphasis.ts).
  private static func isPunctuation(_ c: Character) -> Bool { c.isPunctuation || c.isSymbol }
  private static func isCJK(_ c: Character) -> Bool { String(c).contains(/^[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/) }
  private static func startsPhrase(_ c: Character) -> Bool { String(c).contains(/^[\p{Ps}\p{Pi}"'`<]/) }
  private static func endsPhrase(_ c: Character) -> Bool { String(c).contains(/^[\p{Pe}\p{Pf}"'`>.?!%:+~…。！？％：]/) }

  private static func opens(_ c: [Character], _ i: Int, _ size: Int) -> Bool {
    guard i + size < c.count, !c[i + size].isWhitespace else { return false }
    let next = c[i + size]
    guard isPunctuation(next), i > 0, !c[i - 1].isWhitespace, !isPunctuation(c[i - 1]) else { return true }
    return startsPhrase(next) && isCJK(c[i - 1])
  }

  /// `from`: where the mark stands that this one would close.
  private static func closes(_ c: [Character], _ k: Int, _ size: Int, from i: Int) -> Bool {
    let last = c[k - 1]
    guard !last.isWhitespace else { return false }
    guard isPunctuation(last), k + size < c.count, !c[k + size].isWhitespace, !isPunctuation(c[k + size]) else { return true }
    guard endsPhrase(last), isCJK(c[k + size]) else { return false }
    let straight: Set<Character> = ["\"", "'"]
    // `(1+2)*개수 + (3+4)*단가`, `좋아!~~ 진짜!~~네`: the first was never an opening one.
    if size == 1 || c[i] == "~", i > 0, endsPhrase(c[i - 1]), !straight.contains(c[i - 1]) { return false }
    guard straight.contains(last) else { return true }
    // A straight quote with nothing before it opens a quotation.
    guard k - 2 >= i + size else { return false }
    let before = c[k - 2]
    return !before.isWhitespace && (straight.contains(before) || !startsPhrase(before))
  }

  private static func run(_ text: String, _ intent: InlinePresentationIntent, _ link: URL?) -> AttributedString {
    var a = AttributedString(text)
    if !intent.isEmpty { a.inlinePresentationIntent = intent }
    if let link { a.link = link }
    return a
  }

  private static func safeURL(_ s: String) -> URL? {
    let t = s.trimmingCharacters(in: .whitespaces)
    // "a.ts:12" reads as a scheme otherwise.
    if t.contains(/^[^:]*[.\/][^:]*(:\d+){1,2}(-\d+)?$/) { return FileLink.url(t) }
    if let u = URL(string: t), let scheme = u.scheme?.lowercased() { return ["http", "https", "mailto"].contains(scheme) ? u : scheme == "file" ? FileLink.url(u.path(percentEncoded: false)) : nil }
    return FileLink.url(t.removingPercentEncoding ?? t)
  }

  private static func find(_ marker: [Character], in c: [Character], from: Int) -> Int? {
    guard from >= 0, c.count >= marker.count else { return nil }
    var j = from
    while j + marker.count <= c.count {
      if Array(c[j..<(j + marker.count)]) == marker { return j }
      j += 1
    }
    return nil
  }

  private static func closing(_ marker: [Character], in c: [Character], from i: Int) -> Int? {
    var from = i + marker.count + 1
    while let k = find(marker, in: c, from: from) {
      if closes(c, k, marker.count, from: i) { return k }
      from = k + 1
    }
    return nil
  }

  private static func parse(_ c: [Character], intent: InlinePresentationIntent, link: URL?) -> AttributedString {
    var out = AttributedString()
    var plain = ""
    func flush() {
      if !plain.isEmpty { out += run(plain, intent, link); plain = "" }
    }
    var i = 0
    let n = c.count
    while i < n {
      let ch = c[i]

      // 이스케이프
      if ch == "\\", i + 1 < n, c[i + 1].isASCII, c[i + 1].isPunctuation || c[i + 1].isSymbol {
        plain.append(c[i + 1])
        i += 2
        continue
      }

      // 인라인 코드
      if ch == "`" {
        var ticks = 0
        while i + ticks < n, c[i + ticks] == "`" { ticks += 1 }
        let fence = Array(repeating: Character("`"), count: ticks)
        var j = i + ticks
        var closing: Int?
        while let k = find(fence, in: c, from: j) {
          // 정확히 같은 길이의 펜스만
          let after = k + ticks
          if (k == 0 || c[k - 1] != "`"), after >= n || c[after] != "`" { closing = k; break }
          j = k + 1
        }
        if let k = closing {
          flush()
          var body = String(c[(i + ticks)..<k]).replacingOccurrences(of: "\n", with: " ")
          if body.count >= 2, body.hasPrefix(" "), body.hasSuffix(" ") { body = String(body.dropFirst().dropLast()) }
          out += Self.run(body, intent.union(.code), link ?? FileLink.inCode(body))
          i = k + ticks
          continue
        }
        plain += String(fence)
        i += ticks
        continue
      }

      // 링크와 이미지
      if ch == "[" || (ch == "!" && i + 1 < n && c[i + 1] == "[") {
        let isImage = ch == "!"
        let open = isImage ? i + 1 : i
        // 짝이 맞는 ]
        var depth = 0
        var close: Int?
        var j = open
        while j < n {
          if c[j] == "[" { depth += 1 } else if c[j] == "]" { depth -= 1; if depth == 0 { close = j; break } }
          j += 1
        }
        if let close, close + 1 < n, c[close + 1] == "(" {
          var pd = 0
          var end: Int?
          var k = close + 1
          while k < n {
            if c[k] == "(" { pd += 1 } else if c[k] == ")" { pd -= 1; if pd == 0 { end = k; break } }
            k += 1
          }
          if let end {
            var dest = String(c[(close + 2)..<end]).trimmingCharacters(in: .whitespaces)
            // [글](주소 "제목")
            if dest.hasPrefix("<"), let close = dest.firstIndex(of: ">") { dest = String(dest[..<close]) } else if let sp = dest.firstIndex(of: " ") { dest = String(dest[..<sp]) }
            dest = dest.trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
            if let url = safeURL(dest) {
              flush()
              let label = Array(c[(open + 1)..<close])
              let shown = label.isEmpty ? Array(dest) : label
              out += parse(isImage && label.isEmpty ? Array("이미지") : shown, intent: intent, link: url)
              i = end + 1
              continue
            }
          }
        }
      }

      // <https://...>
      if ch == "<", let close = c[i...].firstIndex(of: ">") {
        let inner = String(c[(i + 1)..<close])
        if !inner.contains(" "), inner.lowercased().hasPrefix("http"), let url = safeURL(inner) {
          flush()
          out += run(inner, intent, url)
          i = close + 1
          continue
        }
      }

      // 맨 주소
      if ch == "h", !isWord(i > 0 ? c[i - 1] : nil), link == nil,
        String(c[i..<min(n, i + 8)]).lowercased().hasPrefix("http://") || String(c[i..<min(n, i + 8)]).lowercased().hasPrefix("https://")
      {
        var j = i
        while j < n, !c[j].isWhitespace, c[j] != "<", c[j] != ">" { j += 1 }
        while j > i, ".,;:!?)'\"".contains(c[j - 1]) {
          // 괄호는 안에서 열린 것이 있을 때만 남긴다
          if c[j - 1] == ")", c[i..<j].filter({ $0 == "(" }).count >= c[i..<j].filter({ $0 == ")" }).count { break }
          j -= 1
        }
        let urlText = String(c[i..<j])
        if urlText.count > 8, let url = safeURL(urlText) {
          flush()
          out += run(urlText, intent, url)
          i = j
          continue
        }
      }

      // 취소선
      if ch == "~", i + 1 < n, c[i + 1] == "~", opens(c, i, 2), let k = closing(["~", "~"], in: c, from: i) {
        flush()
        out += parse(Array(c[(i + 2)..<k]), intent: intent.union(.strikethrough), link: link)
        i = k + 2
        continue
      }

      // 굵은 기울임(***글***)
      if ch == "*", i + 2 < n, c[i + 1] == "*", c[i + 2] == "*", i + 3 < n, c[i + 3] != "*", opens(c, i, 3), let k = closing(["*", "*", "*"], in: c, from: i) {
        flush()
        out += parse(Array(c[(i + 3)..<k]), intent: intent.union([.stronglyEmphasized, .emphasized]), link: link)
        i = k + 3
        continue
      }

      // 굵게(**글**, __글__). 한글 조사가 바로 붙어도 굵게로 본다
      if (ch == "*" || ch == "_"), i + 1 < n, c[i + 1] == ch {
        let m: [Character] = [ch, ch]
        let prevOK = ch == "*" || !isWord(i > 0 ? c[i - 1] : nil)
        // __글__은 둘레가 글자에 붙어 있으면 굵게로 보지 않는다(__init__ 같은 이름이 깨지지 않게. 웹도 같은 규칙으로 이스케이프한다)
        if prevOK, i + 2 < n, !c[i + 2].isWhitespace, ch == "*" ? opens(c, i, 2) : !isWord(c[i + 2]) {
          var from = i + 2
          var closing: Int?
          while let k = find(m, in: c, from: from) {
            if k > i + 2, !c[k - 1].isWhitespace, ch == "*" ? closes(c, k, 2, from: i) : (!isWord(c[k - 1]) && !isWord(k + 2 < n ? c[k + 2] : nil)) { closing = k; break }
            from = k + 1
          }
          if let k = closing {
            flush()
            out += parse(Array(c[(i + 2)..<k]), intent: intent.union(.stronglyEmphasized), link: link)
            i = k + 2
            continue
          }
        }
      }

      // 기울임(*글*, _글_)
      if ch == "*" || ch == "_" {
        let prevOK = ch == "*" || !isWord(i > 0 ? c[i - 1] : nil)
        if prevOK, i == 0 || c[i - 1] != ch, i + 1 < n, !c[i + 1].isWhitespace, c[i + 1] != ch, ch == "_" || opens(c, i, 1) {
          var k = i + 1
          var closing: Int?
          while k < n {
            if c[k] == ch, k > i + 1, !c[k - 1].isWhitespace, k + 1 >= n || c[k + 1] != ch, c[k - 1] != ch, ch == "*" ? closes(c, k, 1, from: i) : !isWord(k + 1 < n ? c[k + 1] : nil) {
              closing = k
              break
            }
            if c[k] == "\\" { k += 1 }
            k += 1
          }
          if let k = closing {
            flush()
            out += parse(Array(c[(i + 1)..<k]), intent: intent.union(.emphasized), link: link)
            i = k + 1
            continue
          }
        }
      }

      plain.append(ch)
      i += 1
    }
    flush()
    return out
  }
}

extension AttributedString {
  /// 속성 없이 글자만
  var plain: String { String(characters) }
}
