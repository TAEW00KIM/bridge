import Foundation
import Testing
@testable import BridgePhone

private let sample = """
앞 문단입니다. **굵게** `code` 그리고 [링크](https://example.com).
둘째 줄.

## 바뀐 곳

- 하나
- 둘
  - 안쪽

- 빈 줄 뒤에도 이어지는 항목

1. 첫째
2. 둘째

```ts
const a = 1;

- 목록이 아님
```

| 화면 | 전 |
|---|---:|
| 장바구니 | 820ms |

> 인용

![화면](/Users/me/shot_1_a.png)

끝 문단 😀입니다.
"""

struct GrowingTests {
  @Test func everyPrefixParsesAsTheWhole() {
    var growing = GrowingMarkdown()
    var text = ""
    for c in sample + "\n\n" + sample {
      text.append(c)
      #expect(growing.update(text) == Markdown.blocks(text), "after \(text.suffix(12))")
    }
  }

  @Test func startsAnewWhenTheTextIsReplaced() {
    var growing = GrowingMarkdown()
    _ = growing.update(sample)
    #expect(growing.update("다른 글\n\n짧게\n\n끝") == Markdown.blocks("다른 글\n\n짧게\n\n끝"))
  }

  @Test func onlyTheEndIsParsedAgain() {
    let long = Array(repeating: "문단입니다. 조금 긴 글이 이어집니다.", count: 400).joined(separator: "\n\n")
    var growing = GrowingMarkdown()
    _ = growing.update(long)
    let clock = ContinuousClock()
    let whole = clock.measure { for _ in 0..<20 { _ = Markdown.blocks(long + "가") } }
    let tail = clock.measure { for i in 0..<20 { _ = growing.update(long + String(repeating: "가", count: i)) } }
    #expect(tail * 4 < whole, "\(tail) \(whole)")
  }

  @Test func pictureOnItsOwnLine() {
    #expect(Markdown.blocks("보세요\n![화면](/Users/me/a_b_c.png)\n![](<~/x y.jpg>)") .suffix(2) == [.picture(path: "/Users/me/a_b_c.png", label: "화면"), .picture(path: "~/x y.jpg", label: "")])
    #expect(Markdown.blocks("![x](/etc/passwd)") != [.picture(path: "/etc/passwd", label: "x")])
  }
}

struct StreamTests {
  @Test func piecesKnownMissingAndOverlapping() {
    var t = StreamedText("가나😀")
    #expect(t.length == 4)
    #expect(t.add("나😀", end: 4) == .known)
    #expect(t.add("😀라", end: 5) == .added)
    #expect(t.text == "가나😀라")
    #expect(t.add("바", end: 7) == .gap)
    #expect(t.text == "가나😀라")
    #expect(t.add("마", end: 6) == .added)
    #expect(t.add("!", end: nil) == .added)
    #expect(t.text == "가나😀라마!")
  }

  @Test func eventsCutAnywhere() {
    let raw = Data("event: ping\r\ndata: {}\r\n\r\nevent: delta\ndata: {\"가\":\"😀\"}\n\n".utf8)
    for size in 1...raw.count {
      var parser = EventParser()
      var out: [String] = []
      for at in stride(from: 0, to: raw.count, by: size) { out += parser.feed(raw[at..<min(raw.count, at + size)]) }
      #expect(out == ["{}", "{\"가\":\"😀\"}"])
    }
  }

  @Test func unknownEventsAreLeftAlone() {
    #expect(SessionEvent.decode("{}") == nil)
    #expect(SessionEvent.decode("{\"type\":\"diagnostics\",\"report\":null}") == nil)
    guard case .delta("t", "x", 3)? = SessionEvent.decode("{\"type\":\"delta\",\"threadId\":\"a\",\"turnId\":\"t\",\"text\":\"x\",\"end\":3}") else { return #expect(Bool(false)) }
  }
}

struct AddressTests {
  @Test(arguments: ["mac.tail0.ts.net", "https://mac.tail0.ts.net:4174", " https://MAC.tail0.ts.net/ "]) func taken(_ s: String) {
    #expect(BridgeAddress(s)?.url.absoluteString == "https://mac.tail0.ts.net:4174")
  }
  @Test(arguments: ["http://mac.tail0.ts.net", "https://evil.com", "https://mac.tail0.ts.net.evil.com", "https://me:pw@mac.tail0.ts.net", "https://ts.net", "javascript:1", "", "http://192.168.0.2:4173"]) func refused(_ s: String) {
    #expect(BridgeAddress(s) == nil)
  }
}

struct AskTests {
  private func option(_ kind: String) throws -> Ask.Option { try JSONDecoder().decode(Ask.Option.self, from: Data("{\"optionId\":\"x\",\"label\":\"l\",\"kind\":\"\(kind)\"}".utf8)) }

  @Test func whateverIsNotARefusalNeedsTheOwner() throws {
    for kind in ["allow_once", "allow_turn", "allow_always", "allow_once_secondary", "", "something_new"] { #expect(try !option(kind).refuses) }
    for kind in ["reject_once", "reject_always", "deny"] { #expect(try option(kind).refuses) }
  }

  @Test func theRestOfAnInputIsNeverHidden() throws {
    func besides(_ detail: String) throws -> String {
      let ask: [String: Any] = ["id": "a", "threadId": "t", "toolName": "Bash", "title": "Bash", "command": "ls", "detail": detail, "options": [], "createdAt": ""]
      return try JSONDecoder().decode(Ask.self, from: JSONSerialization.data(withJSONObject: ask)).besides
    }
    #expect(try besides("{\"command\":\"ls\"}") == "")
    #expect(try besides("{\"command\":\"ls\",\"dangerouslyDisableSandbox\":\"yes\",\"description\":\"보기\"}") == "dangerouslyDisableSandbox: yes\ndescription: 보기")
    #expect(try besides("{\"command\":\"ls -la\"}") == "{\"command\":\"ls -la\"}")
    #expect(try besides("그냥 글") == "그냥 글")
  }

  @Test func answersHaveTheFormTheAdaptersRead() throws {
    var a = QuestionAnswers()
    a.byQuestion["q"] = .init(selected: ["main"], other: "")
    let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(a)) as? [String: [String: [String: Any]]]
    #expect(json?["__bridge_answers__"]?["q"]?["selected"] as? [String] == ["main"])
  }
}

struct RowTests {
  @Test func aFinishedAnswerKeepsTheRowsItHadWhileItCame() {
    var growing = GrowingMarkdown()
    let blocks = growing.update(sample)
    let live = ChatRows.rows(of: Turn(id: "t", role: "primary", response: sample, status: "running"), blocks: blocks)
    let done = ChatRows.rows(of: Turn(id: "t", role: "primary", response: sample))
    #expect(live == done)
    #expect(Set(done.map(\.id)).count == done.count)
  }

  @Test func aLongRecordOfToolsIsOneRow() {
    let rows = ChatRows.rows(of: Turn(id: "t", role: "primary", response: "끝", toolCount: 231, toolErrors: 2))
    #expect(rows.count == 2)
    #expect(rows[0].kind == .tools(turnID: "t", count: 231, errors: 2, live: nil))
  }

  @Test func attachmentsLeaveTheText() {
    let events = "[{\"kind\":\"attachment\",\"path\":\"/d/uploads/a.jpg\",\"name\":\"a.jpg\"}]"
    let (text, files) = ChatRows.attachments(Turn(id: "t", role: "user", prompt: "봐 주세요\n\n[첨부 파일 (직접 읽어 확인해 주세요)]\n- /d/uploads/a.jpg", toolEvents: events))
    #expect(text == "봐 주세요")
    #expect(files.map(\.path) == ["/d/uploads/a.jpg"])
  }

  /// The way to other files does not reach the folder of what was sent.
  @Test func aSentPictureComesFromItsOwnAddress() {
    let events = "[{\"kind\":\"attachment\",\"path\":\"/d/uploads/a.jpg\",\"url\":\"/api/uploads/a.jpg\"},{\"kind\":\"attachment\",\"path\":\"/p/b.png\",\"url\":\"/api/files/raw?path=%2Fp%2Fb.png\"}]"
    let (_, files) = ChatRows.attachments(Turn(id: "t", role: "user", prompt: "봐 주세요", toolEvents: events))
    #expect(files.map(\.path) == ["/api/uploads/a.jpg", "/p/b.png"])
    #expect(files.map(\.name) == ["a.jpg", "b.png"])
  }

  @Test(arguments: [("src/a.ts", "src/a.ts"), ("src/a.ts:12", "src/a.ts"), ("/Users/me/b.md:3:9", "/Users/me/b.md"), ("a.ts#L12-L20", "a.ts"), ("<문서/새 글.md>", "문서/새 글.md"), ("%ED%95%9C.md", "한.md"), ("file:///Users/me/b.md", "/Users/me/b.md")])
  func linksToFilesOpenHere(_ written: String, _ path: String) {
    guard case .paragraph(let text)? = Markdown.blocks("[글](\(written))").first else { return #expect(Bool(false)) }
    #expect(text.runs.compactMap(\.link).first.flatMap(FileLink.path) == path)
  }

  @Test(arguments: ["https://example.com/a.ts", "mailto:a@example.com"]) func otherLinksLeaveTheApp(_ written: String) {
    guard case .paragraph(let text)? = Markdown.blocks("[글](\(written))").first else { return #expect(Bool(false)) }
    #expect(text.runs.compactMap(\.link).first?.absoluteString == written)
  }

  @Test(arguments: ["javascript:alert(1)", "tel:112", "#곳", "app-settings:x"]) func whatIsNeitherIsNoLink(_ written: String) {
    guard case .paragraph(let text)? = Markdown.blocks("[글](\(written))").first else { return #expect(Bool(false)) }
    #expect(text.runs.allSatisfy { $0.link == nil })
  }

  /// The same cases as in the web app (src/utils/koreanEmphasis.test.ts).
  private func marked(_ text: String) -> String {
    let a = Markdown.inline(text)
    return a.runs.map { run in
      let i = run.inlinePresentationIntent ?? []
      var t = String(a[run.range].characters)
      if i.contains(.code) { t = "<c>\(t)</c>" }
      if i.contains(.strikethrough) { t = "<s>\(t)</s>" }
      if i.contains(.emphasized) { t = "<i>\(t)</i>" }
      if i.contains(.stronglyEmphasized) { t = "<b>\(t)</b>" }
      return t
    }.joined()
  }

  @Test func boldEndsBeforeAParticle() {
    #expect(marked(#"**"주문과 배송"**라고"#) == #"<b>"주문과 배송"</b>라고"#)
    #expect(marked("**합계(쿠폰 제외)**은") == "<b>합계(쿠폰 제외)</b>은")
    for inner in ["\"외교\"", "“외교”", "‘외교’", "'외교'", "시각(일각)", "[외교]", "〈외교〉", "「외교」", "끝.", "왜?", "와!", "30%", "등…"] {
      for (mark, tag) in [("**", "b"), ("*", "i"), ("~~", "s")] { #expect(marked("앞 \(mark)\(inner)\(mark)라고 봅니다") == "앞 <\(tag)>\(inner)</\(tag)>라고 봅니다") }
    }
    #expect(marked("**`a.ts`**라고") == "<b><c>a.ts</c></b>라고")
    #expect(marked(#"***"가"***라고"#) == #"<b><i>"가"</i></b>라고"#)
    #expect(marked(#"이것은**"가"**입니다"#) == #"이것은<b>"가"</b>입니다"#)
    #expect(marked(#"**"가"**와 **"나"**를"#) == #"<b>"가"</b>와 <b>"나"</b>를"#)
    #expect(marked("**가**(나)**다**") == "<b>가</b>(나)<b>다</b>")
    #expect(marked(#""**가**"라고 "**나**"라고"#) == #""<b>가</b>"라고 "<b>나</b>"라고"#)
    #expect(marked("(**가**)와 (**나**)를") == "(<b>가</b>)와 (<b>나</b>)를")
  }

  @Test func starsThatAreNoMarksStay() {
    for s in ["이름*, 이메일*", "항목**, 비고**", "이름*: 필수, 이메일*: 선택", "안녕~~, 잘가~~", "좋아~~! 진짜~~!", "좋아!~~ 진짜!~~네", "(100+20)*개수 + (30+40)*단가",
      "src/*한글과 lib/*영문", "src/**한글과 docs/**영문", "<*가, <*나", "가*>, 나*>", #"한마디로 **"외교"#, #"한마디로 **"외교"*"#, "**", "2 * 3 * 4", "*.ts와 *.js를",
      "5%~가격, 7%~나이", "10~20%와 30%~40%로", "snake_case_(가)_나", #"**앞 "**가"#] { #expect(marked(s) == s) }
    #expect(marked(#"`**"가"**라고`"#) == #"<c>**"가"**라고</c>"#)
    #expect(marked(#"\*\*"가"\*\*라고"#) == #"**"가"**라고"#)
    #expect(marked("***both***") == "<b><i>both</i></b>")
    #expect(marked("**bold** and *em*, ~~gone~~.") == "<b>bold</b> and <i>em</i>, <s>gone</s>.")
  }

  /// The same cases as in the web app (src/utils/inlineLink.test.ts).
  @Test func aPathInBackticksIsALink() {
    func path(_ s: String) -> String? { Markdown.inline("앞 `\(s)`을 봅니다").runs.compactMap(\.link).first.flatMap(FileLink.path) }
    for p in ["~/Desktop/md/demo-20260101/design-system.html", "/Users/demo/Projects/app/src/a.ts", "~/Desktop/내 문서/회의 노트 (1).md", "~/Library/Application Support/Demo/state.json",
      "~/notes/C# 50% & 정리.PDF", "src/a.ts", "docs/b.md", "./a.ts", "../other/a.ts", ".github/workflows/ci.yml", "문서/보고.md", "app/[id]/page.tsx"] { #expect(path(p) == p) }
    for line in [":12", ":12-20", ":12:3", ":12:3-14:5", "#L12", "#L12-L20"] { #expect(path("src/a.ts" + line) == "src/a.ts") }
    for s in ["rm -rf /tmp/x", "rm docs/b.md", "node scripts/a.mjs", "cat ~/a.md", "~/run.sh out.txt", "~/bin/tool --out a.json", "~/bin/tool ~/a.md", "~/a.sh && ~/b.sh", "src/a.ts src/b.ts",
      "src/a.ts,src/b.ts", "~/bin/tool out.txt", "KEY=src/a.ts", "sh ./a.sh", "echo x > src/a.ts", "/api/files/raw", "/api/schema.json", "/sw.js", "/compact", "/tmp/a.log", "feature/ios-app",
      "origin/release-1.2", "v1.2.3", "1.2/1.3", "index.ts", "README.md", "~/Desktop/md", "~/Desktop/md/", "~/Applications/Demo.app", "~/.zshrc", "~/demo/.env", "src/.ts", "certs/a.pem",
      "@scope/pkg/index.js", "src/**/*.ts", "src/…/a.ts", "src/{a,b}.ts", "raw/<id>.md", "$HOME/a.md", "example.com/a.html", "file:///Users/demo/a.md", "host:~/a.log", "main:src/a.ts",
      "//cdn/a.js", "src/a.ts?raw=1"] { #expect(path(s) == nil, "\(s)") }
    #expect(Markdown.inline("`https://example.com/a.html`").runs.compactMap(\.link).first?.absoluteString == "https://example.com/a.html")
    #expect(Markdown.inline("[글](https://example.com/b) `글`").runs.compactMap(\.link).count == 1)
  }

  @Test func onlyTheLastExpiredRequestCanBeAskedForAgain() {
    let expired = Turn(id: "x", role: "system", prompt: "/expired", response: "30분 동안 답이 없어 실행하지 않았습니다: git push")
    let answer = Turn(id: "a", role: "primary", response: "끝"), user = Turn(id: "u", role: "user", prompt: "다음")
    #expect(ChatRows.lastExpired([user, expired, answer]) == "x")
    #expect(ChatRows.lastExpired([expired, answer, user]) == nil)
    #expect(ChatRows.lastExpired([expired, Turn(id: "c", role: "system", prompt: "/clear")]) == nil)
    #expect(ChatRows.lastExpired([expired, Turn(id: "r", role: "user", prompt: "보고", sourceKind: "child_report")]) == "x")
  }

  @Test func everyCommandOfAChainStartsALine() {
    #expect(Ask.steps("npm test && git push origin main || echo no") == "npm test &&\ngit push origin main ||\necho no")
    #expect(Ask.steps("git status") == "git status")
  }

  @Test func theReachOfLeaveIsSaid() throws {
    func said(_ label: String) throws -> String { try JSONDecoder().decode(Ask.Option.self, from: Data("{\"optionId\":\"x\",\"label\":\"\(label)\",\"kind\":\"allow_turn\"}".utf8)).said }
    #expect(try said("이 턴 bash 모두 허용") == "이번 답이 끝날 때까지 이 세션의 명령 모두 허용")
    #expect(try said("이 턴 figma 모두 허용") == "이번 답이 끝날 때까지 이 세션의 figma 모두 허용")
    #expect(try said("Always allow") == "Always allow")
  }

  @Test func reportShowsWhatTheChildSaid() {
    let r = ChildReport.parse("[하위 세션 보고]\n\n- 세션: 배송비 (시험) (threadId: 0b0b0b0b-0000-4000-8000-000000000000)\n  상태: 완료\n  최종 응답 앞부분:\n    고쳤습니다.\n\n    끝.")
    #expect(r == ChildReport(title: "배송비 (시험)", status: "완료", more: 0, body: "고쳤습니다.\n\n끝.", from: "0b0b0b0b-0000-4000-8000-000000000000"))
    #expect(ChildReport.parse("그냥 글") == nil)
  }
}
