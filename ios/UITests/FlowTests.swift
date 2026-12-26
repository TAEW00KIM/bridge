import XCTest

// <notify.h> has no module of its own.
@_silgen_name("notify_register_check") private func notify_register_check(_ name: UnsafePointer<CChar>, _ token: UnsafeMutablePointer<Int32>) -> UInt32
@_silgen_name("notify_set_state") private func notify_set_state(_ token: Int32, _ state: UInt64) -> UInt32
@_silgen_name("notify_post") private func notify_post(_ name: UnsafePointer<CChar>) -> UInt32

/// The daily way through the app against the made-up server (scripts/try-ios.ts, port 4391). Pictures go to the
/// folder in SHOTS when it is set.
final class FlowTests: XCTestCase {
  private let board = "http://127.0.0.1:4392"
  private var app: XCUIApplication!

  override func setUp() {
    continueAfterFailure = false
    app = XCUIApplication()
    app.launchArguments = ["-tryAddress", "http://127.0.0.1:4391", "-AppleLanguages", "(ko)", "-AppleLocale", "ko_KR"]
  }

  // Not in a `defer`: a failure ends the test without running it, and every later one would lie on its side.
  override func tearDown() { XCUIDevice.shared.orientation = .portrait }

  /// The switchboard of the made-up server.
  @discardableResult private func ask(_ path: String, _ body: String = "") throws -> Any {
    var r = URLRequest(url: URL(string: board + path)!)
    r.httpMethod = body.isEmpty && !path.contains("allow") && !path.contains("cut") && !path.contains("remove") ? "GET" : "POST"
    if r.httpMethod == "POST" { r.httpBody = Data(body.utf8) }
    let done = expectation(description: path)
    nonisolated(unsafe) var got: Any = [:]
    URLSession.shared.dataTask(with: r) { data, _, _ in
      if let data { got = (try? JSONSerialization.jsonObject(with: data)) ?? [:] }
      done.fulfill()
    }.resume()
    wait(for: [done], timeout: 10)
    return got
  }
  private func encoded(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .alphanumerics)! }

  private func holds(_ element: XCUIElement, _ what: String, _ seconds: Double) -> Bool {
    let sought = NSPredicate(format: what), end = Date().addingTimeInterval(seconds)
    while Date() < end { if element.exists, sought.evaluate(with: element) { return true }; usleep(200_000) }
    return false
  }

  private func shot(_ name: String) {
    let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    a.name = name
    a.lifetime = .keepAlways
    add(a)
  }

  /// Registers when this phone is not yet let in.
  private func enter() throws {
    app.launch()
    let ready = app.buttons["drawer"]
    if app.buttons["번호 받기"].waitForExistence(timeout: 4) {
      app.buttons["번호 받기"].tap()
      XCTAssertTrue(app.staticTexts["code"].waitForExistence(timeout: 5))
      shot("register")
      try ask("/allow")
    }
    XCTAssertTrue(ready.waitForExistence(timeout: 10))
  }

  /// From the drawer, which is open, to a page of the settings.
  private func settings(_ page: String) {
    app.buttons["settings"].tap()
    let row = app.buttons[page]
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    row.tap()
  }

  private func open(_ title: String) {
    app.buttons["drawer"].tap()
    // Not "지난 작업 14" for "지난 작업 1".
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label MATCHES %@", title + "([^0-9].*)?")).firstMatch
    _ = row.waitForExistence(timeout: 3)
    for _ in 0..<8 where !(row.exists && row.isHittable) { app.swipeUp() }
    XCTAssertTrue(row.exists)
    row.tap()
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 5))
  }

  private func say(_ text: String) {
    app.textViews["message"].tap()
    app.textViews["message"].typeText(text)
    app.buttons["send"].tap()
  }

  private func answer(of title: String, _ look: (String) -> Bool, _ seconds: Double = 15) throws -> String {
    let end = Date().addingTimeInterval(seconds)
    var last = ""
    while Date() < end {
      let turns = try ask("/turns?n=2&of=\(encoded(title))") as? [[String: Any]] ?? []
      if let t = turns.first(where: { $0["role"] as? String == "primary" }), t["status"] as? String == "done" { last = t["response"] as? String ?? "" }
      if look(last) { return last }
      usleep(200_000)
    }
    XCTFail("no such answer: \(last.prefix(80))")
    return last
  }

  func testSendAndRead() throws {
    try enter()
    open("환불 규칙 문서")
    say("답하기: 첫 답입니다")
    XCTAssertTrue(app.staticTexts["첫 답입니다"].waitForExistence(timeout: 15))
    XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", "답하기: 첫 답입니다")).count, 1, "the sent message is there once")
  }

  func testRefuseNeedsNoFace() throws {
    try enter()
    open("상품 목록 첫 화면 빠르게")
    say("허용 물어봐: npm run deploy")
    XCTAssertTrue(app.buttons["refuse"].waitForExistence(timeout: 15))
    usleep(700_000)
    app.buttons["refuse"].tap()
    XCTAssertTrue(app.staticTexts["거부되어 실행하지 않았습니다."].waitForExistence(timeout: 15))
  }

  private func enrolFace() {
    var token: Int32 = 0
    _ = notify_register_check("com.apple.BiometricKit.enrollmentChanged", &token)
    _ = notify_set_state(token, 1)
    _ = notify_post("com.apple.BiometricKit.enrollmentChanged")
  }

  /// Leave goes out after the face was seen, and not before.
  func testAllowOnlyAfterFace() throws {
    enrolFace()
    try enter()
    let title = "배송비 계산 시험 고치기"
    open(title)
    say("허용 물어봐: git push origin main")
    XCTAssertTrue(app.buttons["allow"].waitForExistence(timeout: 15))
    shot("approval")
    app.buttons["allow"].tap()
    // The first time the system asks whether the app may use Face ID.
    let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let ok = system.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["허용", "확인", "승인", "OK", "Allow"])).firstMatch
    if ok.waitForExistence(timeout: 3) { ok.tap() }
    usleep(2_000_000)
    let turns = try ask("/turns?n=1&of=\(encoded(title))") as? [[String: Any]]
    XCTAssertEqual(turns?.first?["status"] as? String, "running", "still waiting while nobody has looked at the phone")
    _ = notify_post("com.apple.BiometricKit_Sim.pearl.match")
    XCTAssertEqual(try answer(of: title) { $0.contains("실행했습니다") }, "실행했습니다: git push origin main")
    XCTAssertTrue(app.staticTexts["실행했습니다: git push origin main"].waitForExistence(timeout: 10))
  }

  func testQuestion() throws {
    try enter()
    open("겨울 여행 글 다듬기")
    say("질문해: 어느 사진을 앞에 둘까요?")
    XCTAssertTrue(app.buttons["answer"].waitForExistence(timeout: 15))
    app.buttons["answer"].tap()
    app.buttons["새 브랜치"].tap()
    app.buttons["답 보내기"].tap()
    _ = try answer(of: "겨울 여행 글 다듬기") { $0.contains("새 브랜치") }
  }

  /// The connection breaks while an answer comes: nothing twice, nothing missing.
  func testCutWhileAnAnswerComes() throws {
    try enter()
    open("사이트맵 오류")
    try ask("/send?to=\(encoded("사이트맵 오류"))", "답하기: 하나둘셋넷다섯여섯일곱여덟아홉열 가나다라마바사아자차카타파하 끝입니다 천천히: 9000")
    usleep(2_500_000)
    try ask("/cut?ms=2500")
    XCTAssertTrue(app.staticTexts["behind"].waitForExistence(timeout: 4))
    shot("behind")
    let full = try answer(of: "사이트맵 오류") { $0.contains("끝입니다") }
    XCTAssertTrue(app.staticTexts[full].waitForExistence(timeout: 10), "the text on the screen is the text on the Mac")
    XCTAssertFalse(app.staticTexts["behind"].exists)
  }

  /// Out of the app and back while an answer comes.
  func testLeaveAndComeBack() throws {
    try enter()
    open("글꼴 바꾸기")
    try ask("/send?to=\(encoded("글꼴 바꾸기"))", "답하기: 앱을 나갔다 와도 이어지는 답입니다 스물네 글자가 넘게 적습니다 천천히: 6000")
    usleep(1_500_000)
    XCUIDevice.shared.press(.home)
    usleep(3_000_000)
    app.activate()
    let full = try answer(of: "글꼴 바꾸기") { $0.contains("적습니다") }
    XCTAssertTrue(app.staticTexts[full].waitForExistence(timeout: 10))
  }

  /// A picture from the phone's library arrives at the Mac with its message.
  func testSendAPicture() throws {
    try enter()
    let title = "사이트맵 오류"
    open(title)
    app.buttons["photos"].tap()
    XCTAssertTrue(app.buttons["파일"].waitForExistence(timeout: 3))
    app.buttons["사진"].tap()
    let first = app.images.matching(NSPredicate(format: "label BEGINSWITH '사진' OR label BEGINSWITH 'Photo'")).firstMatch
    XCTAssertTrue(first.waitForExistence(timeout: 10))
    first.tap()
    for name in ["추가", "완료", "Add"] where app.buttons[name].exists { app.buttons[name].tap(); break }
    XCTAssertTrue(app.buttons["사진 빼기"].waitForExistence(timeout: 10))
    say("답하기: 사진을 받았습니다")
    _ = try answer(of: title) { $0.contains("사진을 받았습니다") }
    let turns = try ask("/turns?n=2&of=\(encoded(title))") as? [[String: Any]] ?? []
    XCTAssertTrue(turns.contains { ($0["pictures"] as? Int ?? 0) == 1 }, "the message came with one picture")
    XCTAssertFalse(app.buttons["사진 빼기"].exists)
    usleep(1_500_000)
    shot("photo")
  }

  /// Large letters: pictures to look at, and nothing out of reach.
  func testLargeLetters() throws {
    app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
    try enter()
    app.buttons["drawer"].tap()
    usleep(600_000)
    shot("large-list")
    app.terminate()
    try enter()
    open("쇼핑몰 결제 개편")
    usleep(1_500_000)
    XCTAssertTrue(app.buttons["photos"].isHittable)
    shot("large-chat")
  }

  /// What is read further up is still there after the phone was turned and turned back.
  func testTurnedWhileReadingAbove() throws {
    try enter()
    open("쇼핑몰 결제 개편")
    let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
    for _ in 0..<4 { top.press(forDuration: 0.01, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)), withVelocity: 1500, thenHoldForDuration: 0.1) }
    usleep(1_500_000)
    shot("turn-1")
    XCUIDevice.shared.orientation = .landscapeLeft
    usleep(1_500_000)
    shot("turn-2")
    XCUIDevice.shared.orientation = .portrait
    usleep(1_500_000)
    shot("turn-3")
  }

  func testAPathInBackticksOpens() throws {
    try enter()
    open("쇼핑몰 결제 개편")
    let path = app.links["src/cart/total.ts"].firstMatch
    XCTAssertTrue(path.waitForExistence(timeout: 5))
    shot("path-1")
    path.tap()
    XCTAssertTrue(app.navigationBars["total.ts"].waitForExistence(timeout: 5))
    usleep(700_000)
    shot("path-2")
  }

  /// Wide code goes back to its beginning before the drawer comes, and then the drawer comes from it as well.
  func testWideCodeAndTheDrawer() throws {
    try enter()
    open("장바구니 검토")
    usleep(1_500_000)
    let code = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH '코드. const sum'")).firstMatch
    reveal(code)
    XCTAssertTrue(code.exists)
    let y = code.frame.minY + 16, page = app.coordinate(withNormalizedOffset: .zero)
    func at(_ x: Double) -> XCUICoordinate { page.withOffset(CGVector(dx: x, dy: y)) }
    // Not a row of it: the drawer stands where it was scrolled to.
    let search = app.textFields["세션 찾기"]
    at(330).press(forDuration: 0.05, thenDragTo: at(120), withVelocity: 600, thenHoldForDuration: 0.2)
    usleep(500_000)
    shot("wide-1")
    at(100).press(forDuration: 0.05, thenDragTo: at(340), withVelocity: 600, thenHoldForDuration: 0.2)
    usleep(500_000)
    shot("wide-2")
    XCTAssertFalse(search.exists && search.isHittable, "the code went back, the drawer stayed shut")
    at(100).press(forDuration: 0.05, thenDragTo: at(340), withVelocity: 600, thenHoldForDuration: 0.2)
    usleep(700_000)
    shot("wide-3")
    XCTAssertTrue(search.isHittable, "from its beginning the drawer opens")
  }

  // MARK: Folders

  private func folder(_ name: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "identifier == 'folder' AND label BEGINSWITH %@", name + ",")).firstMatch }
  private func row(_ title: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label CONTAINS %@", title)).firstMatch }

  func testFolders() throws {
    try enter()
    app.buttons["drawer"].tap()
    let shop = folder("쇼핑몰")
    XCTAssertTrue(shop.waitForExistence(timeout: 3))
    usleep(700_000)
    shot("folders-1")
    // Clear of the field at the bottom.
    app.swipeUp(velocity: .slow)
    usleep(700_000)
    XCTAssertTrue(row("쇼핑몰 결제 개편").isHittable)
    shop.tap()
    XCTAssertTrue(row("쇼핑몰 결제 개편").waitForNonExistence(timeout: 3))
    // Something runs inside: the shut folder tells.
    try ask("/send?to=\(encoded("검색 색인 다시 만들기"))", "도구: 20000 | npm run measure")
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'folder' AND label CONTAINS '쇼핑몰' AND label CONTAINS '도는 세션 있음'")).firstMatch.waitForExistence(timeout: 10))
    shot("folders-2")
    let group = app.buttons.matching(NSPredicate(format: "identifier == 'group' AND label BEGINSWITH '개발'")).firstMatch
    group.tap()
    XCTAssertTrue(shop.waitForNonExistence(timeout: 3))
    shot("folders-3")
    app.terminate()
    try enter()
    app.buttons["drawer"].tap()
    XCTAssertTrue(group.waitForExistence(timeout: 5))
    usleep(700_000)
    XCTAssertFalse(shop.exists, "as it was left")
    group.tap()
    XCTAssertTrue(shop.waitForExistence(timeout: 3))
    XCTAssertEqual(shop.value as? String, "접음")
    // What is looked for is found in a shut folder too.
    app.textFields["세션 찾기"].tap()
    app.textFields["세션 찾기"].typeText("환불")
    XCTAssertTrue(row("환불 규칙 문서").waitForExistence(timeout: 3))
    usleep(500_000)
    shot("folders-4")
    app.buttons["keyboardDown"].tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))
    XCTAssertTrue(row("환불 규칙 문서").exists)
    app.textFields["세션 찾기"].tap()
    for _ in 0..<2 { app.textFields["세션 찾기"].typeText(XCUIKeyboardKey.delete.rawValue) }
    app.buttons["keyboardDown"].tap()
    shop.tap()
    XCTAssertTrue(row("쇼핑몰 결제 개편").waitForExistence(timeout: 3))
  }

  /// A folder without a session: one is started in it, the folder gets another name and another group.
  func testFolderNewSessionRenameMove() throws {
    try enter()
    app.buttons["drawer"].tap()
    let empty = app.buttons.matching(NSPredicate(format: "identifier == 'folder' AND label BEGINSWITH '새 앱 구상'")).firstMatch
    // Clear of the field at the bottom, which would be touched in its place.
    for _ in 0..<8 where !(empty.exists && empty.frame.maxY < 700) { app.swipeUp(velocity: .slow) }
    empty.press(forDuration: 1)
    XCTAssertTrue(app.buttons["이름 바꾸기"].waitForExistence(timeout: 3))
    usleep(500_000)
    shot("folder-menu")
    app.buttons["이름 바꾸기"].tap()
    let field = app.alerts.textFields.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 3))
    field.typeText(" 2")
    app.alerts.buttons["바꾸기"].tap()
    XCTAssertTrue(folder("새 앱 구상 2").waitForExistence(timeout: 5))
    folder("새 앱 구상 2").press(forDuration: 1)
    let move = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '그룹 옮기기'")).firstMatch
    XCTAssertTrue(move.waitForExistence(timeout: 3))
    move.tap()
    XCTAssertTrue(app.buttons["생활"].waitForExistence(timeout: 3))
    usleep(400_000)
    shot("folder-move")
    app.buttons["생활"].tap()
    let home = app.buttons.matching(NSPredicate(format: "identifier == 'group' AND label BEGINSWITH '생활'")).firstMatch
    for _ in 0..<8 where !(home.exists && home.isHittable) { app.swipeUp() }
    XCTAssertTrue(home.label.contains("폴더 3개"), home.label)
    let add = app.buttons["새 앱 구상 2에 새 세션"]
    for _ in 0..<8 where !(add.exists && add.isHittable) { app.swipeUp() }
    add.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH '새 세션'")).firstMatch.waitForExistence(timeout: 3))
    usleep(500_000)
    shot("new-menu")
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH '새 세션'")).firstMatch.tap()
    XCTAssertTrue(app.staticTexts["맡길 일을 적어 주세요."].waitForExistence(timeout: 8))
    usleep(600_000)
    shot("folder-new")
    say("답하기: 새 세션의 첫 답")
    XCTAssertTrue(app.staticTexts["새 세션의 첫 답"].waitForExistence(timeout: 15))
  }

  /// Another model than the usual one, chosen before the session is there.
  func testNewSessionWithAModel() throws {
    try enter()
    app.buttons["drawer"].tap()
    app.buttons["비서에 새 세션"].tap()
    XCTAssertTrue(app.buttons["Claude Code"].waitForExistence(timeout: 5))
    app.buttons["Claude Code"].tap()
    let sonnet = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Sonnet'")).firstMatch
    XCTAssertTrue(sonnet.waitForExistence(timeout: 3))
    usleep(400_000)
    shot("new-models")
    sonnet.tap()
    XCTAssertTrue(app.staticTexts["맡길 일을 적어 주세요."].waitForExistence(timeout: 8))
    app.textViews["message"].tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Sonnet'")).firstMatch.waitForExistence(timeout: 3))
  }

  func testPinArchiveAndBack() throws {
    try enter()
    app.buttons["drawer"].tap()
    let one = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label BEGINSWITH '지난 작업 12'")).firstMatch
    XCTAssertTrue(one.waitForExistence(timeout: 3))
    one.press(forDuration: 1)
    app.buttons["고정"].tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label BEGINSWITH '지난 작업 12' AND label CONTAINS '고정함'")).firstMatch.waitForExistence(timeout: 5))
    let other = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label BEGINSWITH '지난 작업 2'")).firstMatch
    XCTAssertLessThan(one.frame.minY, other.frame.minY, "pinned stands above, as on the Mac")
    shot("pinned")
    one.press(forDuration: 1)
    app.buttons["보관"].tap()
    XCTAssertTrue(one.waitForNonExistence(timeout: 5))
    settings("archive")
    let put = app.buttons.matching(NSPredicate(format: "identifier == 'archived' AND label BEGINSWITH '지난 작업 12,'")).firstMatch
    XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
    app.searchFields.firstMatch.tap()
    app.searchFields.firstMatch.typeText("작업 12")
    XCTAssertTrue(put.waitForExistence(timeout: 5))
    shot("archive")
    // Read without being put back.
    put.tap()
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 5))
    usleep(800_000)
    shot("archived-open")
    app.buttons["drawer"].tap()
    settings("archive")
    app.searchFields.firstMatch.tap()
    app.searchFields.firstMatch.typeText("작업 12")
    XCTAssertTrue(put.waitForExistence(timeout: 5))
    put.swipeLeft()
    app.buttons["되돌리기"].tap()
    XCTAssertTrue(put.waitForNonExistence(timeout: 5))
    // The first one ends the search.
    app.buttons["닫기"].firstMatch.tap()
    usleep(700_000)
    app.navigationBars["보관함"].buttons.firstMatch.tap()
    app.navigationBars["설정"].buttons["닫기"].tap()
    XCTAssertTrue(app.navigationBars["설정"].waitForNonExistence(timeout: 5))
    for _ in 0..<10 where !(one.exists && one.isHittable) { app.swipeDown() }
    XCTAssertTrue(one.isHittable, "back in its folder")
  }

  func testTheMenuBehindTheTitle() throws {
    try enter()
    let title = app.buttons["title"]
    open("검색 색인 다시 만들기")
    title.tap()
    XCTAssertTrue(app.buttons["변경 내용"].waitForExistence(timeout: 3))
    usleep(400_000)
    shot("title-menu")
    app.buttons["변경 내용"].tap()
    let file = app.buttons.matching(NSPredicate(format: "identifier == 'changed' AND label BEGINSWITH 'src/cart/total.ts'")).firstMatch
    XCTAssertTrue(file.waitForExistence(timeout: 5))
    // The only one with a content stands open.
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'freeOver'")).firstMatch.waitForExistence(timeout: 3))
    shot("changes")
    app.buttons["닫기"].tap()
    title.tap()
    app.buttons["이름 바꾸기"].tap()
    XCTAssertTrue(app.alerts.textFields.firstMatch.waitForExistence(timeout: 3))
    XCTAssertEqual(app.alerts.textFields.firstMatch.value as? String, "검색 색인 다시 만들기")
    app.alerts.textFields.firstMatch.typeText(" 3")
    app.alerts.buttons["바꾸기"].tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '검색 색인 다시 만들기 3'")).firstMatch.waitForExistence(timeout: 5))
    say("답하기: 네")
    XCTAssertTrue(app.staticTexts["네"].waitForExistence(timeout: 15))
    usleep(1_500_000)
    title.tap()
    app.buttons["문맥 줄이기"].tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH '지난 대화를 짧게'")).firstMatch.waitForExistence(timeout: 3))
    usleep(400_000)
    shot("compact")
  }

  /// No other test speaks to this session.
  func testNothingToShortenYet() throws {
    try enter()
    open("지난 작업 7")
    app.buttons["title"].tap()
    XCTAssertTrue(app.buttons["보관"].waitForExistence(timeout: 3))
    XCTAssertFalse(app.buttons["문맥 줄이기"].exists, "nothing was said yet that could be made shorter")
  }

  /// What another session wrote does not look like the user's words. Its name leads there.
  func testWordsOfAnotherSession() throws {
    try enter()
    open("결제사 응답 살피기")
    let from = app.buttons["sentFrom"]
    XCTAssertTrue(from.waitForExistence(timeout: 5))
    XCTAssertTrue(from.label.hasPrefix("장바구니 검토에서 보냄"), from.label)
    usleep(700_000)
    shot("sent")
    app.buttons["sentText"].tap()
    XCTAssertTrue(app.buttons["세션 열기"].waitForExistence(timeout: 5))
    app.buttons["닫기"].tap()
    from.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '장바구니 검토'")).firstMatch.waitForExistence(timeout: 5))
  }

  func testWorkThatWasCutOff() throws {
    try ask("/interrupted?to=\(encoded("사이트맵 오류"))", " ")
    try enter()
    open("사이트맵 오류")
    XCTAssertTrue(app.buttons["cutGoOn"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.buttons["cutGoOn"].label, "확인하고 잇기")
    usleep(500_000)
    shot("cut")
    app.buttons["cutLeave"].tap()
    XCTAssertTrue(app.buttons["cutGoOn"].waitForNonExistence(timeout: 5))
  }

  /// Beside the work, which goes on. Not a word of it stays in the conversation.
  func testAskBeside() throws {
    try enter()
    let title = "겨울 여행 글 다듬기"
    open(title)
    say("도구: 25000 | npm run measure")
    XCTAssertTrue(app.buttons["멈추기"].waitForExistence(timeout: 10))
    app.textViews["message"].tap()
    app.textViews["message"].typeText("지금 어디까지 됐나요?")
    app.buttons["send"].press(forDuration: 1)
    XCTAssertTrue(app.buttons["멈추지 않고 옆에서 묻기"].waitForExistence(timeout: 3))
    usleep(400_000)
    shot("aside-menu")
    app.buttons["멈추지 않고 옆에서 묻기"].tap()
    XCTAssertTrue(app.staticTexts["곁답: 지금 어디까지 됐나요?"].waitForExistence(timeout: 10))
    shot("aside")
    app.buttons["닫기"].tap()
    app.textViews["message"].tap()
    app.textViews["message"].typeText("/btw 두 번째")
    app.buttons["send"].tap()
    XCTAssertTrue(app.staticTexts["곁답: 두 번째"].waitForExistence(timeout: 10))
    app.buttons["닫기"].tap()
    XCTAssertTrue(app.buttons["멈추기"].exists, "it still works")
    let turns = try ask("/turns?n=4&of=\(encoded(title))") as? [[String: Any]] ?? []
    XCTAssertFalse(turns.contains { ($0["prompt"] as? String ?? "").contains("어디까지") })
    app.buttons["send"].tap()
  }

  /// A request for work that another session gave says so.
  func testAnotherSessionsWorkAsks() throws {
    try enter()
    let title = "지난 작업 5"
    open(title)
    try ask("/send?to=\(encoded(title))&from=\(encoded("장바구니 검토"))", "질문해: 어느 쪽으로 할까요?")
    XCTAssertTrue(app.buttons["answer"].waitForExistence(timeout: 15))
    app.buttons["answer"].tap()
    XCTAssertTrue(app.staticTexts["장바구니 검토에서 맡긴 일"].waitForExistence(timeout: 8))
    XCTAssertFalse(app.staticTexts["맡긴 일"].exists)
    usleep(500_000)
    shot("asked-by-another")
    app.buttons["새 브랜치"].tap()
    app.buttons["답 보내기"].tap()
    _ = try answer(of: title) { $0.contains("새 브랜치") }
  }

  func testBotAndItsSchedule() throws {
    try enter()
    app.buttons["drawer"].tap()
    let bot = app.buttons.matching(NSPredicate(format: "identifier == 'bot' AND label BEGINSWITH '정리 봇'")).firstMatch
    XCTAssertTrue(bot.waitForExistence(timeout: 5))
    usleep(600_000)
    shot("bots")
    let info = app.buttons["정리 봇의 확인할 것과 예약"]
    info.tap()
    let row = app.buttons["schedule"]
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    XCTAssertTrue(row.label.contains("평일 09:00"), row.label)
    let on = app.switches["아침 정리"]
    XCTAssertEqual(on.value as? String, "1")
    on.switches.firstMatch.exists ? on.switches.firstMatch.tap() : on.tap()
    XCTAssertTrue(holds(on, "value == '0'", 5))
    row.tap()
    XCTAssertTrue(app.buttons["runNow"].waitForExistence(timeout: 3))
    usleep(400_000)
    shot("bot")
    app.buttons["runNow"].tap()
    XCTAssertTrue(app.staticTexts["시작했습니다."].waitForExistence(timeout: 5))
    app.navigationBars.buttons["닫기"].tap()
    bot.tap()
    XCTAssertTrue(app.staticTexts["어제 한 일을 정리했습니다."].waitForExistence(timeout: 15))
    shot("bot-talk")
    // A Mac that keeps the results tells them beside the bot.
    app.buttons["drawer"].tap()
    info.tap()
    XCTAssertTrue(app.buttons["schedule"].waitForExistence(timeout: 5))
    usleep(800_000)
    shot("bot-results")
  }

  /// From a starting point to its first conversation, with its schedule turned on.
  func testNewBot() throws {
    try enter()
    app.buttons["drawer"].tap()
    let new = app.buttons["newBot"]
    XCTAssertTrue(new.waitForExistence(timeout: 5))
    new.tap()
    let kind = app.buttons.matching(NSPredicate(format: "identifier == 'template' AND label BEGINSWITH '하루 정리'")).firstMatch
    XCTAssertTrue(kind.waitForExistence(timeout: 5))
    usleep(400_000)
    shot("bot-kinds")
    kind.tap()
    let make = app.buttons["makeBot"]
    XCTAssertTrue(make.waitForExistence(timeout: 5))
    XCTAssertFalse(make.isEnabled, "what it has to know is missing")
    let name = app.textFields["botName"]
    name.tap()
    name.typeText(" 봇")
    let mine = app.descendants(matching: .any).matching(identifier: "need 이름").firstMatch
    mine.tap()
    mine.typeText("시험")
    let on = app.switches["byItself"]
    on.switches.firstMatch.exists ? on.switches.firstMatch.tap() : on.tap()
    usleep(600_000)
    shot("bot-form")
    XCTAssertTrue(make.isEnabled)
    make.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '하루 정리 봇'")).firstMatch.waitForExistence(timeout: 10))
    app.buttons["drawer"].tap()
    let info = app.buttons["하루 정리 봇의 확인할 것과 예약"]
    XCTAssertTrue(info.waitForExistence(timeout: 5))
    info.tap()
    let runs = app.switches["퇴근 전 정리"]
    XCTAssertTrue(runs.waitForExistence(timeout: 5))
    XCTAssertEqual(runs.value as? String, "1")
  }

  /// From words of one's own: what the Mac made of them is read first, and only then there is a bot.
  func testABotFromWords() throws {
    try enter()
    app.buttons["drawer"].tap()
    let new = app.buttons["newBot"]
    XCTAssertTrue(new.waitForExistence(timeout: 5))
    new.tap()
    let wish = app.descendants(matching: .any).matching(identifier: "wish").firstMatch
    try XCTSkipUnless(wish.waitForExistence(timeout: 5), "this server makes no drafts")
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'template' AND label BEGINSWITH '남은 일 정리'")).firstMatch.waitForExistence(timeout: 3))
    shot("bot-wish")
    // One that would be let go further than a draft may is not taken, and the words stay.
    wish.tap()
    wish.typeText("넓게")
    app.buttons["draft"].tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '넓은 권한'")).firstMatch.waitForExistence(timeout: 5))
    XCTAssertTrue((wish.value as? String ?? "").contains("넓게"))
    wish.typeText(XCUIKeyboardKey.delete.rawValue + XCUIKeyboardKey.delete.rawValue + "이슈 정리")
    app.buttons["draft"].tap()
    let make = app.buttons["makeBot"]
    XCTAssertTrue(make.waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '읽기만 합니다'")).firstMatch.exists)
    usleep(600_000)
    shot("bot-draft")
    make.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '열린 이슈 정리'")).firstMatch.waitForExistence(timeout: 10))
    app.buttons["drawer"].tap()
    let info = app.buttons["열린 이슈 정리의 확인할 것과 예약"]
    XCTAssertTrue(info.waitForExistence(timeout: 5))
    info.tap()
    XCTAssertTrue(holds(app.switches["아침 이슈 정리"], "value == '0'", 5), "nothing starts by itself unless it is turned on")
  }

  /// One that looks at a page needs its address; run by hand the first time there is nothing new yet.
  func testABotThatLooks() throws {
    try enter()
    app.buttons["drawer"].tap()
    app.buttons["newBot"].tap()
    let kind = app.buttons.matching(NSPredicate(format: "identifier == 'template' AND label BEGINSWITH '웹 페이지 살피기'")).firstMatch
    try XCTSkipUnless(app.descendants(matching: .any).matching(identifier: "wish").firstMatch.waitForExistence(timeout: 5), "this server looks at nothing")
    for _ in 0..<4 where !(kind.exists && kind.isHittable) { app.swipeUp() }
    kind.tap()
    let make = app.buttons["makeBot"], page = app.descendants(matching: .any).matching(identifier: "botPage").firstMatch
    XCTAssertTrue(make.waitForExistence(timeout: 5))
    XCTAssertFalse(make.isEnabled)
    page.tap()
    page.typeText("example.com")
    XCTAssertTrue(holds(make, "isEnabled == YES", 3))
    app.swipeDown()
    usleep(600_000)
    shot("bot-page")
    make.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '웹 페이지 살피기'")).firstMatch.waitForExistence(timeout: 10))
    app.buttons["drawer"].tap()
    let info = app.buttons["웹 페이지 살피기의 확인할 것과 예약"]
    XCTAssertTrue(info.waitForExistence(timeout: 5))
    info.tap()
    app.buttons["schedule"].tap()
    app.buttons["runNow"].tap()
    XCTAssertTrue(app.staticTexts["새로 알릴 것이 없었습니다."].waitForExistence(timeout: 45))
  }

  func testAllSchedules() throws {
    try enter()
    app.buttons["drawer"].tap()
    settings("schedules")
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'schedule' AND label BEGINSWITH '링크 점검' AND label CONTAINS '12시간마다, 블로그'")).firstMatch.waitForExistence(timeout: 5))
    usleep(400_000)
    shot("schedules")
  }

  func testNewFolder() throws {
    try enter()
    app.buttons["drawer"].tap()
    let new = app.buttons["newFolder"]
    for _ in 0..<10 where !(new.exists && new.frame.maxY < 760) { app.swipeUp() }
    new.tap()
    let note = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '새 노트'")).firstMatch
    XCTAssertTrue(note.waitForExistence(timeout: 5))
    note.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "identifier == 'here' AND label ENDSWITH '새 노트'")).firstMatch.waitForExistence(timeout: 5))
    usleep(400_000)
    shot("new-folder")
    app.buttons["이 폴더 넣기"].tap()
    XCTAssertTrue(app.navigationBars["새 폴더"].waitForNonExistence(timeout: 5))
    for _ in 0..<10 where !(folder("새 노트").exists && folder("새 노트").isHittable) { app.swipeDown() }
    XCTAssertTrue(folder("새 노트").exists)
    // And out of the list again. What goes with it is said first.
    folder("새 노트").press(forDuration: 1)
    app.buttons["목록에서 빼기"].tap()
    XCTAssertTrue(app.alerts.staticTexts.matching(NSPredicate(format: "label CONTAINS '파일은 그대로 남습니다'")).firstMatch.waitForExistence(timeout: 5))
    shot("folder-out")
    app.alerts.buttons["빼기"].tap()
    XCTAssertTrue(folder("새 노트").waitForNonExistence(timeout: 5))
  }

  /// Back to an earlier message, and the way back from there.
  func testBackToAMessage() throws {
    try enter()
    let title = "사이트맵 오류", words = "답하기: 되돌려 볼 답"
    open(title)
    say(words)
    _ = try answer(of: title) { $0.contains("되돌려 볼 답") }
    let mine = app.staticTexts[words]
    XCTAssertTrue(mine.waitForExistence(timeout: 5))
    usleep(800_000)
    mine.press(forDuration: 1)
    app.buttons["여기로 되돌리기"].tap()
    XCTAssertTrue(app.buttons["되돌리기"].waitForExistence(timeout: 3))
    usleep(400_000)
    shot("back-asked")
    app.buttons["되돌리기"].tap()
    let undo = app.buttons["undoRewind"]
    XCTAssertTrue(undo.waitForExistence(timeout: 5))
    XCTAssertEqual(app.textViews["message"].value as? String, words)
    XCTAssertTrue(mine.waitForNonExistence(timeout: 5))
    shot("back")
    undo.tap()
    XCTAssertTrue(mine.waitForExistence(timeout: 5))
    XCTAssertTrue(undo.waitForNonExistence(timeout: 5))
    XCTAssertNotEqual(app.textViews["message"].value as? String, words)
  }

  /// Ticked on the phone it is ticked on the Mac, and a button of it says its words.
  func testCardOfAnAgent() throws {
    try enter()
    let title = "사이트맵 오류"
    open(title)
    let check = app.buttons.matching(NSPredicate(format: "identifier == 'cardCheck' AND label BEGINSWITH '화면 확인'")).firstMatch
    for _ in 0..<6 where !(check.exists && check.isHittable) { app.swipeDown() }
    XCTAssertTrue(check.isHittable)
    XCTAssertFalse(check.isSelected)
    check.tap()
    XCTAssertTrue(holds(check, "isSelected == YES", 5))
    let part = app.buttons["바뀐 줄"]
    let go = app.buttons.matching(NSPredicate(format: "identifier == 'cardAction' AND label BEGINSWITH '이대로 올리기'")).firstMatch
    let high = go.frame.minY - part.frame.maxY
    part.tap()
    XCTAssertTrue(app.staticTexts["+ const depth = 4;"].waitForExistence(timeout: 3))
    usleep(700_000)
    shot("card")
    // The row has grown with it: nothing lies over anything.
    XCTAssertGreaterThan(go.frame.minY - part.frame.maxY, high + 20)
    for _ in 0..<4 where !go.isHittable { app.swipeUp() }
    go.tap()
    _ = try answer(of: title) { $0.contains("카드에서 올리기를 골랐습니다") }
  }

  func testAFileOfTheProject() throws {
    try enter()
    open("장바구니 검토")
    app.buttons["title"].tap()
    app.buttons["파일"].tap()
    let field = app.searchFields.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    field.tap()
    field.typeText("total")
    let one = app.buttons.matching(NSPredicate(format: "identifier == 'found' AND label CONTAINS 'total.ts'")).firstMatch
    XCTAssertTrue(one.waitForExistence(timeout: 5))
    usleep(400_000)
    shot("files")
    one.tap()
    XCTAssertTrue(app.textViews.matching(NSPredicate(format: "label CONTAINS 'freeOver' OR value CONTAINS 'freeOver'")).firstMatch.waitForExistence(timeout: 5))
  }

  /// Turned on, told of a session, touched, and turned off again.
  func testNotifications() throws {
    try enter()
    open("글꼴 바꾸기")
    func page() {
      app.buttons["drawer"].tap()
      settings("notices")
      XCTAssertTrue(app.navigationBars["알림"].waitForExistence(timeout: 5))
    }
    func pushed() throws -> Bool { (try ask("/pushed") as? [String: Any])?["registered"] as? Bool ?? false }
    func wait(_ on: Bool) throws { let end = Date().addingTimeInterval(15); while try pushed() != on, Date() < end { usleep(300_000) }; XCTAssertEqual(try pushed(), on) }
    page()
    let toggle = app.switches["push"]
    func turn() { toggle.switches.firstMatch.exists ? toggle.switches.firstMatch.tap() : toggle.tap() }
    // Left on by an earlier run on this phone.
    if toggle.value as? String == "1" { turn(); try wait(false) }
    turn()
    let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let ok = system.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["허용", "Allow"])).firstMatch
    if ok.waitForExistence(timeout: 5) { ok.tap() }
    try wait(true)
    XCTAssertTrue(app.buttons["시험 알림 보내기"].waitForExistence(timeout: 5))
    shot("push")
    // All the way: this app, Bridge, and what stands in for the relay and Apple.
    app.buttons["시험 알림 보내기"].tap()
    XCTAssertTrue(system.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '브릿지 알림이 연결되었습니다'")).firstMatch.waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["보냈습니다. 곧 알림이 옵니다."].waitForExistence(timeout: 5))
    usleep(6_000_000)
    // About another session, while a page of the drawer lies over the conversation.
    let title = "장바구니 검토"
    // Words of this run: what earlier ones left behind stays in the list of the phone.
    let run = String(UUID().uuidString.prefix(6))
    func note(_ words: String) -> XCUIElement { system.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch }
    try ask("/notify?of=\(encoded(title))&say=one\(run)")
    XCTAssertTrue(note("one\(run)").waitForExistence(timeout: 8))
    shot("banner")
    note("one\(run)").tap()
    let head = app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH %@", title)).firstMatch
    XCTAssertTrue(head.waitForExistence(timeout: 8))
    XCTAssertTrue(holds(head, "isHittable == YES", 5))
    // About the one that is looked at nothing comes.
    usleep(1_500_000)
    try ask("/notify?of=\(encoded(title))&say=two\(run)")
    XCTAssertFalse(note("two\(run)").waitForExistence(timeout: 4))
    // About another one it does. When that one is opened by hand, it is gone from the list.
    let other = "글꼴 바꾸기"
    try ask("/notify?of=\(encoded(other))&say=three\(run)")
    XCTAssertTrue(note("three\(run)").waitForExistence(timeout: 8))
    XCTAssertTrue(note("three\(run)").waitForNonExistence(timeout: 12))
    open(other)
    usleep(1_500_000)
    system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.002)).press(forDuration: 0.1, thenDragTo: system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
    usleep(1_200_000)
    shot("list")
    XCTAssertFalse(note("three\(run)").exists)
    XCTAssertFalse(note("two\(run)").exists)
    app.activate()
    usleep(800_000)
    page()
    turn()
    try wait(false)
    // Taken away from the Mac while they are on: the Mac forgets the number too.
    turn()
    try wait(true)
    app.navigationBars["알림"].buttons.firstMatch.tap()
    XCTAssertTrue(app.navigationBars["설정"].waitForExistence(timeout: 5))
    app.swipeUp()
    app.buttons["disconnect"].tap()
    app.alerts.buttons["끊기"].tap()
    XCTAssertTrue(app.buttons["번호 받기"].waitForExistence(timeout: 8))
    XCTAssertFalse(try pushed())
  }

  /// Beside the words and the buttons a touch puts the keyboard away; on them it does what it always does.
  func testTheKeyboardGoesWithATouchBeside() throws {
    try enter()
    open("장바구니 검토")
    let field = app.textViews["message"], keyboard = app.keyboards.firstMatch
    let list = app.collectionViews["messages"]
    func write() { field.tap(); XCTAssertTrue(keyboard.waitForExistence(timeout: 5)); usleep(700_000) }
    write()
    field.typeText("abc")
    // Between the buttons of the bar, and at its left rim.
    for place in [CGVector(dx: 250, dy: app.buttons["photos"].frame.midY), CGVector(dx: 16, dy: field.frame.midY)] {
      app.coordinate(withNormalizedOffset: .zero).withOffset(place).tap()
      usleep(700_000)
      XCTAssertTrue(keyboard.exists, "the bar is not beside the field")
    }
    // The line of the tools opens, and the keyboard stays.
    func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)) }
    // Without a fling: what is sought would fly past.
    func pull() { at(200, 180).press(forDuration: 0.05, thenDragTo: at(200, 330), withVelocity: 300, thenHoldForDuration: 0.2); usleep(300_000) }
    let all = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '도구 '"))
    func seen() -> XCUIElement? { all.allElementsBoundByIndex.first { $0.frame.minY > 130 && $0.frame.maxY < field.frame.minY - 30 } }
    for _ in 0..<16 where seen() == nil { pull() }
    let tools = try XCTUnwrap(seen())
    XCTAssertTrue(keyboard.exists)
    let height = list.cells.count
    tools.tap()
    usleep(900_000)
    XCTAssertTrue(keyboard.exists, "a line that opens leaves the keyboard")
    XCTAssertNotEqual(list.cells.count, height, "and it did open")
    shot("keyboard-up")
    XCTAssertTrue(app.buttons["title"].isHittable && app.buttons["drawer"].isHittable, "the rows behind the bar do not stand before it")
    // At the edge, beside a step.
    at(5, tools.frame.maxY + 40).tap()
    XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
    XCTAssertTrue((field.value as? String ?? "").contains("abc"), "what was written stays")
    shot("keyboard-gone")
    // A long touch chooses, it does not put anything away.
    write()
    let words = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH '고친 곳을 정리해'")).firstMatch
    for _ in 0..<16 where !(words.exists && words.frame.minY > 130 && words.frame.maxY < field.frame.minY - 30) { pull() }
    XCTAssertTrue(words.exists && words.isHittable)
    words.press(forDuration: 1)
    XCTAssertTrue(app.buttons["전체 복사"].waitForExistence(timeout: 3))
    shot("keyboard-menu")
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
    usleep(700_000)
    // Nothing of it is left for whoever comes after this.
    if !keyboard.exists { write() }
    // At its end, wherever the cursor was put.
    field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    usleep(400_000)
    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 5))
    XCTAssertTrue(holds(field, "NOT (value CONTAINS 'abc')", 3))
    usleep(600_000)
    // And where there is no row at all.
    app.launch()
    XCTAssertTrue(app.buttons["drawer"].waitForExistence(timeout: 10))
    app.buttons["drawer"].tap()
    app.buttons.matching(identifier: "bot").firstMatch.tap()
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    usleep(700_000)
    write()
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3)).tap()
    XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
  }

  // MARK: The keyboard goes on every page where something is written

  private func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)) }

  /// Writes, touches a place where there is nothing, and finds the words still there.
  private func write(_ words: String, in field: XCUIElement, then x: CGFloat, _ y: CGFloat, _ what: String) {
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 6), what)
    field.tap()
    XCTAssertTrue(keyboard.waitForExistence(timeout: 5), what)
    usleep(700_000)
    field.typeText(words)
    at(x, y).tap()
    XCTAssertTrue(keyboard.waitForNonExistence(timeout: 4), "\(what): a touch beside puts it away")
    XCTAssertTrue((field.value as? String ?? "").contains(words), "\(what): what was written stays")
  }
  private func again(_ field: XCUIElement) { field.tap(); XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5)); usleep(700_000) }

  func testKeyboardWhereSomethingIsSought() throws {
    try enter()
    app.buttons["drawer"].tap()
    let seek = app.textFields["세션 찾기"]
    write("hero", in: seek, then: 170, 420, "drawer")
    again(seek)
    seek.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 6) + "12")
    // The sign before the field belongs to it.
    at(seek.frame.minX - 18, seek.frame.midY).tap()
    usleep(900_000)
    XCTAssertTrue(app.keyboards.firstMatch.exists, "the box is not beside the field")
    // A row is opened by the first touch, with the keyboard still up.
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label BEGINSWITH '지난 작업 12'")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    row.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '지난 작업 12'")).firstMatch.waitForExistence(timeout: 5))
    app.buttons["drawer"].tap()
    if app.buttons["settings"].waitForExistence(timeout: 3) == false { at(170, 420).tap() }
    settings("archive")
    write("zz", in: app.searchFields.firstMatch, then: 200, 330, "archive")
    app.terminate()
    try enter()
    open("장바구니 검토")
    app.buttons["photos"].tap()
    app.buttons["스킬"].tap()
    write("zz", in: app.searchFields.firstMatch, then: 200, 330, "skills")
    app.terminate()
    try enter()
    app.buttons["title"].tap()
    app.buttons["파일"].tap()
    let files = app.searchFields.firstMatch
    write("total", in: files, then: 200, 420, "files")
    again(files)
    let one = app.buttons.matching(NSPredicate(format: "identifier == 'found' AND label CONTAINS 'total.ts'")).firstMatch
    XCTAssertTrue(one.waitForExistence(timeout: 5))
    one.tap()
    XCTAssertTrue(app.navigationBars["total.ts"].waitForExistence(timeout: 5), "opened by the first touch")
  }

  func testKeyboardWhereSomethingIsMade() throws {
    try enter()
    app.buttons["drawer"].tap()
    app.buttons["newBot"].tap()
    let wish = app.descendants(matching: .any).matching(identifier: "wish").firstMatch
    if wish.waitForExistence(timeout: 3) { write("abc", in: wish, then: 330, 150, "wish") }
    app.buttons.matching(NSPredicate(format: "identifier == 'template' AND label BEGINSWITH '하루 정리'")).firstMatch.tap()
    let name = app.textFields["botName"]
    write("abc", in: name, then: 200, 155, "name of a bot")
    again(name)
    // A switch and a menu are pressed by the first touch.
    let on = app.switches["byItself"]
    for _ in 0..<4 where !(on.exists && on.frame.maxY < app.keyboards.firstMatch.frame.minY - 90) { at(200, 330).press(forDuration: 0.05, thenDragTo: at(200, 250), withVelocity: 300, thenHoldForDuration: 0.2) }
    XCTAssertEqual(on.value as? String, "0")
    on.switches.firstMatch.exists ? on.switches.firstMatch.tap() : on.tap()
    XCTAssertTrue(holds(on, "value == '1'", 4))
    app.terminate()
    try enter()
    app.buttons["drawer"].tap()
    let new = app.buttons["newFolder"]
    for _ in 0..<10 where !(new.exists && new.frame.maxY < 760) { app.swipeUp() }
    new.tap()
    let called = app.textFields["folderName"]
    write("abc", in: called, then: 200, 400, "name of a folder")
    again(called)
    let note = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '새 노트'")).firstMatch
    XCTAssertTrue(note.exists)
    note.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "identifier == 'here' AND label ENDSWITH '새 노트'")).firstMatch.waitForExistence(timeout: 5), "opened by the first touch")
  }

  func testKeyboardWhereSomethingIsAnswered() throws {
    try enter()
    open("겨울 여행 글 다듬기")
    try ask("/send?to=\(encoded("겨울 여행 글 다듬기"))", "질문해: 어느 사진을 앞에 둘까요? | 바다 | 산")
    XCTAssertTrue(app.buttons["answer"].waitForExistence(timeout: 15))
    app.buttons["answer"].tap()
    let own = app.descendants(matching: .any).matching(identifier: "ownAnswer").firstMatch
    XCTAssertTrue(own.waitForExistence(timeout: 5))
    usleep(600_000)
    write("abc", in: own, then: 200, 110, "an answer")
    shot("keyboard-answer")
    again(own)
    let sea = app.buttons["바다"]
    XCTAssertTrue(sea.exists)
    sea.tap()
    XCTAssertTrue(holds(sea, "isSelected == YES", 4), "chosen by the first touch")
    app.terminate()
    // The name of a session, in a question over the page.
    try enter()
    app.buttons["drawer"].tap()
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label BEGINSWITH '지난 작업'")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    row.press(forDuration: 1)
    app.buttons["이름 바꾸기"].tap()
    let name = app.alerts.textFields.firstMatch
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    usleep(700_000)
    name.typeText("abc")
    // Around the question: what is touched in it iOS keeps to itself.
    at(200, 120).tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 4), "a name")
    XCTAssertTrue((name.value as? String ?? "").contains("abc"))
    app.alerts.buttons["취소"].tap()
    // The address of the Mac.
    app.buttons["settings"].tap()
    XCTAssertTrue(app.navigationBars["설정"].waitForExistence(timeout: 5))
    app.swipeUp()
    app.buttons["주소 바꾸기"].tap()
    let address = app.textFields["address"]
    XCTAssertTrue(address.waitForExistence(timeout: 5))
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    usleep(700_000)
    at(200, 430).tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 4), "the address")
    XCTAssertTrue((address.value as? String ?? "").contains("127.0.0.1"))
    app.buttons["취소"].tap()
    XCTAssertTrue(app.buttons["drawer"].waitForExistence(timeout: 5))
  }

  /// Work that is only in the copy of a session is asked about once more before the folder goes.
  func testAFolderWithWorkThatIsNowhereElse() throws {
    let made = try XCTUnwrap(ask("/worktree?allow=1") as? [String: Any]), copy = try XCTUnwrap(made["copy"] as? String)
    try XCTSkipUnless(made["asksFirst"] as? Bool == true, "this server does not ask yet")
    func there() throws -> Bool { (try ask("/exists?path=\(encoded(copy))") as? [String: Any])?["there"] as? Bool ?? false }
    try enter()
    app.buttons["drawer"].tap()
    let one = folder("묵은 실험")
    for _ in 0..<10 where !(one.exists && one.isHittable) { app.swipeUp() }
    func out() { one.press(forDuration: 1); app.buttons["목록에서 빼기"].tap(); XCTAssertTrue(app.alerts.buttons["빼기"].waitForExistence(timeout: 5)); app.alerts.buttons["빼기"].tap() }
    out()
    let again = app.alerts.buttons["변경까지 지우고 빼기"]
    XCTAssertTrue(again.waitForExistence(timeout: 8))
    XCTAssertTrue(app.alerts.staticTexts.matching(NSPredicate(format: "label CONTAINS '커밋하지 않은 파일 1개'")).firstMatch.exists)
    usleep(500_000)
    shot("unsaved")
    app.alerts.buttons["취소"].tap()
    usleep(700_000)
    XCTAssertTrue(one.exists)
    XCTAssertTrue(try there(), "nothing is gone yet")
    out()
    XCTAssertTrue(again.waitForExistence(timeout: 8))
    again.tap()
    XCTAssertTrue(one.waitForNonExistence(timeout: 8))
    XCTAssertFalse(try there())
  }

  func testASkillFromThePlus() throws {
    try enter()
    open("글꼴 바꾸기")
    app.buttons["photos"].tap()
    app.buttons["스킬"].tap()
    XCTAssertTrue(app.navigationBars["스킬"].waitForExistence(timeout: 5))
    let one = app.buttons.matching(identifier: "skill").firstMatch
    XCTAssertTrue(one.waitForExistence(timeout: 5))
    one.tap()
    let field = app.textViews["message"]
    XCTAssertTrue(holds(field, "value BEGINSWITH '/'", 5))
  }

  /// As it was put, it stands in the drawer and on the Mac.
  func testOrderOfTheFolders() throws {
    try enter()
    app.buttons["drawer"].tap()
    let folders = app.buttons.matching(identifier: "folder")
    XCTAssertTrue(folders.firstMatch.waitForExistence(timeout: 5))
    let one = app.buttons.matching(NSPredicate(format: "identifier == 'folder'")).firstMatch
    one.press(forDuration: 1)
    app.buttons["폴더 순서 바꾸기"].tap()
    XCTAssertTrue(app.navigationBars["폴더 순서"].waitForExistence(timeout: 5))
    usleep(500_000)
    shot("order")
    let handles = app.buttons.matching(NSPredicate(format: "label ENDSWITH '재정렬' OR label BEGINSWITH 'Reorder'"))
    XCTAssertGreaterThan(handles.count, 1, app.debugDescription)
    // Which of the two comes first is not the same in every run of the server.
    let two = ["견적 보고서", "사내 도구"].sorted { a, b in
      func top(_ name: String) -> CGFloat { handles.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch.frame.minY }
      return top(a) < top(b)
    }
    let upper = handles.matching(NSPredicate(format: "label BEGINSWITH %@", two[0])).firstMatch, lower = handles.matching(NSPredicate(format: "label BEGINSWITH %@", two[1])).firstMatch
    lower.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.6, thenDragTo: upper.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1)))
    usleep(700_000)
    XCTAssertGreaterThan(upper.frame.minY, lower.frame.minY)
    app.buttons["saveOrder"].tap()
    XCTAssertTrue(app.navigationBars["폴더 순서"].waitForNonExistence(timeout: 5))
    usleep(1_000_000)
    XCTAssertGreaterThan(folder(two[0]).frame.minY, folder(two[1]).frame.minY, "so it stands in the drawer")
  }

  func testDeleteASession() throws {
    try enter()
    let title = "지난 작업 9"
    open(title)
    app.buttons["title"].tap()
    app.buttons["지우기"].tap()
    XCTAssertTrue(app.alerts.staticTexts.matching(NSPredicate(format: "label CONTAINS '되돌릴 수 없습니다'")).firstMatch.waitForExistence(timeout: 5))
    shot("delete")
    app.alerts.buttons["취소"].tap()
    XCTAssertNotNil((try ask("/thread?of=\(encoded(title))") as? [String: Any])?["id"])
    app.buttons["title"].tap()
    app.buttons["지우기"].tap()
    app.alerts.buttons["지우기"].tap()
    // Another page stands in its place.
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH %@", title + ",")).firstMatch.waitForNonExistence(timeout: 5))
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 5))
    XCTAssertNil((try ask("/thread?of=\(encoded(title))") as? [String: Any])?["id"])
  }

  /// Held back at once, let further only after the face was seen.
  func testHowFarItMayGo() throws {
    enrolFace()
    try enter()
    let title = "결제사 응답 살피기"
    func mode() throws -> String? { (try ask("/thread?of=\(encoded(title))") as? [String: Any])?["claude_perm_mode"] as? String }
    func choose(_ name: String) {
      app.buttons["title"].tap()
      app.buttons.matching(NSPredicate(format: "label BEGINSWITH '권한 방식'")).firstMatch.tap()
      let one = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
      XCTAssertTrue(one.waitForExistence(timeout: 3))
      usleep(400_000)
      shot("perm-\(name)")
      one.tap()
    }
    open(title)
    choose("계획만")
    let end = Date().addingTimeInterval(5)
    while try mode() != "plan", Date() < end { usleep(200_000) }
    XCTAssertEqual(try mode(), "plan")
    usleep(800_000)
    choose("편집은 허용")
    let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let ok = system.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["허용", "확인", "승인", "OK", "Allow"])).firstMatch
    if ok.waitForExistence(timeout: 3) { ok.tap() }
    usleep(2_000_000)
    XCTAssertEqual(try mode(), "plan", "nobody has looked at the phone")
    _ = notify_post("com.apple.BiometricKit_Sim.pearl.match")
    let last = Date().addingTimeInterval(8)
    while try mode() != "acceptEdits", Date() < last { usleep(200_000) }
    XCTAssertEqual(try mode(), "acceptEdits")
  }

  func testWhatItDidWithAnother() throws {
    try enter()
    open("장바구니 검토")
    let line = app.buttons["went"]
    XCTAssertTrue(line.waitForExistence(timeout: 5))
    XCTAssertTrue(line.label.contains("결제사 응답 살피기에 보냄"), line.label)
    shot("went")
    line.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'title' AND label BEGINSWITH '결제사 응답 살피기'")).firstMatch.waitForExistence(timeout: 5))
  }

  /// Numbers only, and gone at once when it is turned off.
  func testTheLockScreen() throws {
    try ask("/live?on=1")
    defer { _ = try? ask("/live?on=0") }
    try enter()
    app.buttons["drawer"].tap()
    app.buttons["settings"].tap()
    let toggle = app.switches["live"]
    XCTAssertTrue(toggle.waitForExistence(timeout: 8))
    func turn() { toggle.switches.firstMatch.exists ? toggle.switches.firstMatch.tap() : toggle.tap() }
    if toggle.value as? String == "1" { turn(); usleep(1_500_000) }
    turn()
    XCTAssertTrue(holds(toggle, "value == '1'", 5))
    usleep(700_000)
    shot("live-setting")
    try ask("/send?to=\(encoded("글꼴 바꾸기"))", "도구: 9000 | npm run measure")
    usleep(3_000_000)
    XCUIDevice.shared.press(.home)
    usleep(2_000_000)
    shot("island")
    let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.002)).press(forDuration: 0.1, thenDragTo: system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
    let words = system.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '도는 중' OR label CONTAINS '내 답을 기다림'")).firstMatch
    XCTAssertTrue(words.waitForExistence(timeout: 8))
    usleep(800_000)
    shot("lock-screen")
    // All is done, and then something begins again: it is told in the same place.
    func said(_ part: String) -> XCUIElement { system.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    app.activate()
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    usleep(9_000_000)
    XCTAssertFalse(((try ask("/live") as? [String: Any])?["token"] as? String ?? "").isEmpty, "the Mac has its number")
    try ask("/send?to=\(encoded("글꼴 바꾸기"))", "도구: 30000 | npm run measure")
    usleep(3_000_000)
    XCUIDevice.shared.press(.home)
    usleep(1_000_000)
    system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.002)).press(forDuration: 0.1, thenDragTo: system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
    XCTAssertTrue(said("도는 중").waitForExistence(timeout: 8), "told again")
    shot("lock-screen-again")
    app.activate()
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    turn()
    XCTAssertTrue(holds(toggle, "value == '0'", 5))
    usleep(2_000_000)
    XCUIDevice.shared.press(.home)
    usleep(1_000_000)
    system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.002)).press(forDuration: 0.1, thenDragTo: system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
    usleep(1_500_000)
    XCTAssertFalse(words.exists)
    app.activate()
  }

  /// Set here, it holds on the Mac and in the conversation that is open.
  func testSettings() throws {
    func mac(_ part: String, _ name: String) throws -> Any? { ((try ask("/settings") as? [String: Any])?[part] as? [String: Any])?[name] }
    func mac(_ part: String, _ name: String, is value: String) throws { let end = Date().addingTimeInterval(6); while "\(try mac(part, name) ?? "")" != value, Date() < end { usleep(200_000) }; XCTAssertEqual("\(try mac(part, name) ?? "")", value) }
    try enter()
    app.buttons["drawer"].tap()
    let gear = app.buttons["settings"]
    XCTAssertTrue(gear.waitForExistence(timeout: 3))
    app.swipeUp()
    XCTAssertTrue(gear.isHittable, "at hand wherever the list stands")
    usleep(500_000)
    shot("gear")
    gear.tap()
    XCTAssertTrue(app.descendants(matching: .any)["macVersion"].waitForExistence(timeout: 5))
    usleep(700_000)
    shot("settings")
    app.buttons["busy"].tap()
    app.buttons["대기열"].tap()
    try mac("general", "busySendMode", is: "queue")
    app.buttons["usualModel"].tap()
    let model = app.buttons.matching(NSPredicate(format: "identifier == 'model' AND label CONTAINS[c] 'sonnet'")).firstMatch
    XCTAssertTrue(model.waitForExistence(timeout: 8))
    model.tap()
    try mac("models", "claude", is: "sonnet")
    try mac("general", "defaultProvider", is: "claude")
    XCTAssertTrue(holds(model, "isSelected == YES", 5))
    shot("model")
    app.navigationBars["새 세션의 모델"].buttons.firstMatch.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'usualModel' AND label CONTAINS[c] 'sonnet'")).firstMatch.waitForExistence(timeout: 5))
    app.buttons["notices"].tap()
    let ends = app.switches["event-done"]
    XCTAssertTrue(ends.waitForExistence(timeout: 5))
    let was = ends.value as? String
    ends.switches.firstMatch.exists ? ends.switches.firstMatch.tap() : ends.tap()
    XCTAssertTrue(holds(ends, "value != '\(was ?? "")'", 5))
    usleep(700_000)
    shot("notices")
    let told = try (mac("notify", "events") as? [String: Any])?["done"] as? Bool
    XCTAssertEqual(told, was != "1")
    app.navigationBars["알림"].buttons.firstMatch.tap()
    app.buttons["look"].tap()
    app.buttons["어둡게"].tap()
    usleep(900_000)
    shot("settings-dark")
    app.navigationBars["설정"].buttons["닫기"].tap()
    usleep(700_000)
    shot("drawer-dark")
    // Also from the start.
    app.terminate()
    app.launch()
    XCTAssertTrue(app.buttons["drawer"].waitForExistence(timeout: 10))
    usleep(1_200_000)
    shot("dark-again")
    app.buttons["drawer"].tap()
    XCTAssertTrue(gear.waitForExistence(timeout: 5))
    // A new session begins with it.
    let plus = app.buttons.matching(identifier: "newSession").firstMatch
    for _ in 0..<6 where !(plus.exists && plus.isHittable) { app.swipeDown() }
    plus.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH '새 세션' AND label CONTAINS[c] 'sonnet'")).firstMatch.waitForExistence(timeout: 5))
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    gear.tap()
    app.buttons["look"].tap()
    app.buttons["시스템"].tap()
    app.buttons["busy"].tap()
    app.buttons["끼어들기"].tap()
    try mac("general", "busySendMode", is: "steer")
  }

  /// The address can be left as it was; the key is gone only when the user says so twice.
  func testAwayFromTheMac() throws {
    try enter()
    app.buttons["drawer"].tap()
    app.buttons["settings"].tap()
    let address = app.buttons["주소 바꾸기"]
    XCTAssertTrue(app.navigationBars["설정"].waitForExistence(timeout: 5))
    app.swipeUp()
    XCTAssertTrue(address.waitForExistence(timeout: 5))
    address.tap()
    let field = app.textFields["address"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    XCTAssertTrue((field.value as? String ?? "").contains("127.0.0.1"))
    shot("address")
    app.buttons["취소"].tap()
    XCTAssertTrue(app.buttons["drawer"].waitForExistence(timeout: 5))
    app.buttons["drawer"].tap()
    app.buttons["settings"].tap()
    XCTAssertTrue(app.navigationBars["설정"].waitForExistence(timeout: 5))
    app.swipeUp()
    XCTAssertTrue(address.waitForExistence(timeout: 5))
    app.buttons["disconnect"].tap()
    XCTAssertTrue(app.alerts.buttons["끊기"].waitForExistence(timeout: 3))
    shot("disconnect")
    app.alerts.buttons["끊기"].tap()
    XCTAssertTrue(app.buttons["번호 받기"].waitForExistence(timeout: 8))
    XCTAssertFalse(app.buttons["disconnect"].exists)
    // And in again.
    try enter()
  }

  func testUsage() throws {
    try enter()
    app.buttons["drawer"].tap()
    settings("usage")
    XCTAssertTrue(app.navigationBars["사용량"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '92% 씀'")).firstMatch.waitForExistence(timeout: 5))
    usleep(2_000_000)
    shot("usage")
  }

  func testAMessageThatWaits() throws {
    try enter()
    let title = "글꼴 바꾸기"
    open(title)
    try ask("/send?to=\(encoded(title))", "도구: 30000 | npm run measure")
    try ask("/queue?to=\(encoded(title))", "답하기: 기다린 말")
    XCTAssertTrue(app.buttons["queueDrop"].waitForExistence(timeout: 10))
    usleep(500_000)
    shot("queued")
    app.buttons["queueDrop"].tap()
    XCTAssertTrue(app.buttons["queueDrop"].waitForNonExistence(timeout: 5))
    app.buttons["send"].tap()
  }

  // MARK: The keyboard

  func testKeyboardGoesDown() throws {
    try enter()
    open("쇼핑몰 결제 개편")
    usleep(1_000_000)
    let down = app.buttons["keyboardDown"], field = app.textViews["message"]
    XCTAssertFalse(down.exists)
    field.tap()
    XCTAssertTrue(down.waitForExistence(timeout: 3))
    usleep(600_000)
    shot("keyboard-1")
    down.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))
    XCTAssertFalse(down.exists)
    field.tap()
    field.typeText("abc")
    shot("keyboard-2")
    down.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))
    XCTAssertEqual(field.value as? String, "abc", "what was written stays")
    shot("keyboard-3")
    // While something further up is read, that stays in its place.
    let list = app.collectionViews["messages"]
    for _ in 0..<2 { list.swipeDown() }
    usleep(1_200_000)
    let y = { () -> CGFloat? in
      let seen = list.staticTexts.allElementsBoundByIndex.first { $0.isHittable && $0.frame.minY > 200 }
      return seen?.frame.minY
    }
    let before = y()
    field.tap()
    XCTAssertTrue(down.waitForExistence(timeout: 3))
    usleep(700_000)
    down.tap()
    usleep(900_000)
    XCTAssertEqual(try XCTUnwrap(before), try XCTUnwrap(y()), accuracy: 2, "back where it was")
    // Behind the last letter, or a part of it stays for the next test.
    field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    for _ in 0..<3 { field.typeText(XCUIKeyboardKey.delete.rawValue) }
    XCTAssertFalse(app.buttons["send"].exists)
  }

  /// Put away while it is on the screen: another one takes its place.
  func testPutAwayWhileOpen() throws {
    try enter()
    open("지난 작업 1")
    app.buttons["drawer"].tap()
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label MATCHES '지난 작업 1[^0-9].*'")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 3))
    row.press(forDuration: 1)
    app.buttons["보관"].tap()
    XCTAssertTrue(row.waitForNonExistence(timeout: 5))
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.5)).tap()
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.textViews["message"].isHittable)
  }

  func testPhoneOnItsSide() throws {
    try enter()
    open("쇼핑몰 결제 개편")
    XCUIDevice.shared.orientation = .landscapeLeft
    usleep(1_500_000)
    XCTAssertTrue(app.textViews["message"].isHittable)
    shot("side-chat")
    app.textViews["message"].tap()
    usleep(1_200_000)
    XCTAssertFalse(app.buttons["send"].exists, "nothing to send, so no button for it")
    app.textViews["message"].typeText("a")
    XCTAssertTrue(app.buttons["send"].waitForExistence(timeout: 3))
    app.textViews["message"].typeText(XCUIKeyboardKey.delete.rawValue)
    shot("side-typing")
  }

  /// Two sessions wait: both are answered one after the other without leaving the conversation.
  func testAnswerOneAfterTheOther() throws {
    try enter()
    open("쇼핑몰 결제 개편")
    try ask("/send?to=\(encoded("검색 색인 다시 만들기"))", "허용 물어봐: npm test && git push origin main")
    let line = app.buttons["otherWaits"]
    XCTAssertTrue(line.waitForExistence(timeout: 15))
    try ask("/send?to=\(encoded("글꼴 바꾸기"))", "질문해: 어느 글꼴로 할까요? | 시스템 글꼴 | 명조")
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'otherWaits' AND label CONTAINS '외 1개'")).firstMatch.waitForExistence(timeout: 10))
    line.tap()
    let title = app.staticTexts["waitingTitle"]
    XCTAssertTrue(title.waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["place"].label.contains("feature/coupon 브랜치"), app.staticTexts["place"].label)
    XCTAssertTrue(title.label.hasSuffix("/2"), title.label)
    usleep(900_000)
    shot("waiting-1")
    app.buttons["refuse"].tap()
    XCTAssertTrue(app.buttons["명조"].waitForExistence(timeout: 10))
    XCTAssertTrue(title.label.hasSuffix("2/2"), title.label)
    app.buttons["명조"].tap()
    usleep(900_000)
    shot("waiting-2")
    app.buttons["답 보내기"].tap()
    _ = try answer(of: "글꼴 바꾸기") { $0.contains("명조") }
    XCTAssertTrue(title.waitForNonExistence(timeout: 5))
    XCTAssertTrue(app.textViews["message"].exists)
  }

  private func reveal(_ what: XCUIElement) {
    for _ in 0..<6 where !(what.exists && what.isHittable && what.frame.minY > 130) { app.collectionViews["messages"].swipeDown(velocity: .slow) }
  }

  /// Everything in a conversation that can be tapped.
  func testWhatADayBrings() throws {
    try enter()
    open("장바구니 검토")
    usleep(1_500_000)
    shot("day-1")
    app.buttons["askAgain"].tap()
    _ = try answer(of: "장바구니 검토") { $0.contains("다시 해 주세요") }
    XCTAssertFalse(app.buttons["askAgain"].exists)
    let code = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH '코드.'")).firstMatch
    reveal(code)
    shot("day-2")
    code.tap()
    XCTAssertTrue(app.textViews["reading"].waitForExistence(timeout: 5))
    shot("code")
    app.buttons["닫기"].tap()
    let linked = app.links["합계 계산"]
    reveal(linked)
    shot("day-3")
    linked.tap()
    XCTAssertTrue(app.textViews["reading"].waitForExistence(timeout: 8))
    XCTAssertTrue((app.textViews["reading"].value as? String ?? "").contains("export function total"))
    shot("file")
    app.buttons["닫기"].tap()
    app.links["환불 규칙"].tap()
    XCTAssertTrue(app.staticTexts["부분 환불"].waitForExistence(timeout: 8))
    shot("document")
    app.buttons["닫기"].tap()
    let tools = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '도구 12번'")).firstMatch
    reveal(tools)
    tools.tap()
    XCTAssertTrue(app.staticTexts["Bash: npm test -- --run cart"].firstMatch.waitForExistence(timeout: 5), "opens below its line")
    usleep(500_000)
    shot("tools")
    tools.tap()
    XCTAssertTrue(app.staticTexts["Bash: npm test -- --run cart"].firstMatch.waitForNonExistence(timeout: 5))
    let thought = app.buttons["생각한 내용"]
    reveal(thought)
    thought.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH '반올림이 두 번'")).firstMatch.waitForExistence(timeout: 5))
    usleep(500_000)
    shot("thought")
  }

  /// A picture is opened large, words are chosen from an answer.
  func testPictureAndCopy() throws {
    try enter()
    open("장바구니 검토")
    let words = app.staticTexts["실제 결제사 응답은 아직 확인하지 못했습니다."]
    XCTAssertTrue(words.waitForExistence(timeout: 5))
    words.press(forDuration: 1.2)
    XCTAssertTrue(app.buttons["골라서 복사"].waitForExistence(timeout: 5))
    shot("copy-menu")
    app.buttons["골라서 복사"].tap()
    XCTAssertTrue(app.textViews["reading"].waitForExistence(timeout: 5))
    XCTAssertTrue((app.textViews["reading"].value as? String ?? "").contains("실제 결제사"))
    shot("copy")
    app.buttons["닫기"].tap()
    let picture = app.buttons["고친 장바구니"]
    reveal(picture)
    usleep(1_200_000)
    picture.tap()
    usleep(1_500_000)
    shot("picture")
    app.buttons["닫기"].tap()
  }
}
