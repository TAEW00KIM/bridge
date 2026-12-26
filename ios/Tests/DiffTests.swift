import Testing
@testable import BridgePhone

struct DiffTests {
  @Test func files() {
    let d = FileDiff.read("""
      diff --git a/src/a b.ts b/src/a b.ts
      index 1..2 100644
      --- a/src/a b.ts
      +++ b/src/a b.ts
      @@ -1,3 +1,3 @@ function total() {
       one
      -two
      +2
      --- not a head
      \\ No newline at end of file
      diff --git a/pic.png b/pic.png
      Binary files a/pic.png and b/pic.png differ
      """)
    #expect(d.map(\.path) == ["src/a b.ts", "pic.png"])
    #expect(d[0].added == 1)
    #expect(d[0].gone == 2)
    #expect(d[0].lines.map(\.text) == ["function total() {", "one", "two", "2", "-- not a head"])
    #expect(d[0].lines.map(\.kind) == [.place, .same, .gone, .added, .gone])
    #expect(d[1].lines.isEmpty)
    #expect(FileDiff.read("").isEmpty)
  }

  /// As git 2 prints them for "문 서/환불 규칙.md" and a file that got another name.
  @Test func namesThatAreNotPlain() {
    let d = FileDiff.read(#"""
      # Staged changes
      diff --git "a/\355\203\255\t\354\235\264\353\246\204.txt" "b/\354\203\210\354\235\264\353\246\204.txt"
      similarity index 100%
      rename from "\355\203\255\t\354\235\264\353\246\204.txt"
      rename to "\354\203\210\354\235\264\353\246\204.txt"


      # Unstaged changes
      diff --git "a/\353\254\270 \354\204\234/\355\231\230\353\266\210 \352\267\234\354\271\231.md" "b/\353\254\270 \354\204\234/\355\231\230\353\266\210 \352\267\234\354\271\231.md"
      --- "a/\353\254\270 \354\204\234/\355\231\230\353\266\210 \352\267\234\354\271\231.md"
      +++ "b/\353\254\270 \354\204\234/\355\231\230\353\266\210 \352\267\234\354\271\231.md"
      @@ -1 +1,2 @@
       a
      +b
      """#)
    #expect(d.map(\.path) == ["새이름.txt", "문 서/환불 규칙.md"])
    #expect(d[1].added == 1)
    let status = [#"M "\353\254\270 \354\204\234/\355\231\230\353\266\210 \352\267\234\354\271\231.md""#, #"R  "\355\203\255\t\354\235\264\353\246\204.txt" -> "\354\203\210\354\235\264\353\246\204.txt""#, "?? new file.ts", "?? docs/"]
    #expect(FileDiff.others(status, beside: d) == ["new file.ts", "docs/"])
  }

  /// Nothing to show is not the same as nothing changed.
  @Test func whatGitCouldNotRead() {
    func state(_ diff: String, _ cut: Bool) -> GitState { GitState(isGit: true, branch: "main", changedFiles: [], diff: diff, truncated: cut) }
    #expect(state("\n\n... (truncated)", true).unread)
    #expect(state("", true).unread)
    #expect(!state("", false).unread)
    #expect(!state("diff --git a/a b/a\n+a\n\n... (truncated)", true).unread)
  }
}
