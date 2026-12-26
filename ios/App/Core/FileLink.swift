import Foundation

/// A link to a file of the Mac. No app has this scheme: it leaves a text only as a tap inside this app.
enum FileLink {
  static let scheme = "bridge-file"

  /// Nil for a place inside the same text.
  static func url(_ path: String) -> URL? {
    guard !path.isEmpty, !path.hasPrefix("#"), !path.hasPrefix("?") else { return nil }
    guard let coded = path.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return nil }
    return URL(string: "\(scheme):\(coded)")
  }

  /// The path without the line that is often named with it ("a.ts:12", "a.ts#L12-L20").
  static func path(_ url: URL) -> String? {
    guard url.scheme == scheme, let coded = url.absoluteString.split(separator: ":", maxSplits: 1).last, let path = String(coded).removingPercentEncoding else { return nil }
    return path.replacing(/(#L?\d+(-L?\d+)?|(:\d+){1,2}(-\d+)?)$/, with: "")
  }

  // MARK: Written as code

  // Only these endings count as a file, so that branches, versions and folders stay plain code. The same list and the
  // same rules as in the web app (src/utils/inlineLink.ts).
  private static let endings: Set<String> = Set("""
    js cjs mjs ts cts mts jsx tsx json json5 jsonc jsonl css scss sass less htm html xml svg vue svelte astro graphql prisma proto
    py ipynb rb php java kt kts swift go rs c cc cpp h hpp m mm cs lua sql sh zsh bash ps1 gradle
    md mdx markdown txt log csv tsv yml yaml toml ini conf cfg plist lock diff patch properties entitlements webmanifest xcconfig xcstrings pbxproj
    png jpg jpeg gif webp avif ico bmp heic heif pdf mp3 mp4 mov m4a wav webm
    doc docx xls xlsx ppt pptx hwp hwpx pages numbers zip dmg sqlite db
    """.split(whereSeparator: \.isWhitespace).map(String.init))

  /// The link of `~/notes/a.md` or `src/a.ts:12` between backticks, when all of it is one path or one web address.
  static func inCode(_ raw: String) -> URL? {
    let text = raw.trimmingCharacters(in: .whitespaces)
    guard text.count <= 1024 else { return nil }
    if text.contains(/^https?:\/\/[^\s<>"'`]+$/.ignoresCase()) { return URL(string: text) }
    guard text.contains("/") else { return nil }
    let path = text.replacing(/(:\d+(-\d+|:\d+(-\d+(:\d+)?)?)?|#L\d+(C\d+)?(-L?\d+(C\d+)?)?)$/, with: "")
    if path.contains(/[*?<>|"`;$\\{}:\p{Cc}]|\.\.\.|…|&&|\/\//) { return nil }
    // `~/run.sh out.txt`, `src/a.ts,src/b.ts`, `~/tool --flag`, `~/bin/tool out.txt`
    if path.contains(/\/bin\/[^\s\/]+\s|\.[a-z][a-z0-9]*[\s,]|\s(--?[a-z0-9]|[~\/]|\.{1,2}\/)/.ignoresCase()) { return nil }
    let name = path.split(separator: "/", omittingEmptySubsequences: false).last ?? ""
    guard let dot = name.lastIndex(of: "."), endings.contains(name[name.index(after: dot)...].lowercased()), !name[..<dot].allSatisfy(\.isWhitespace) else { return nil }
    if !path.contains(/^(~|\/Users\/[^\/]+)\//) {
      // Not `/api/x.json`, `@scope/x.js`, `KEY=a/b.ts`, `example.com/a.html`; with a space it could be a command.
      if path.contains(/^[\/~@]|[\s=&%#!'^]/) || path.contains(/^[^.\/][^\/]*\./) { return nil }
    }
    return url(path)
  }
}
