import XCTest

@_silgen_name("notify_register_check") private func notify_register_check(_ name: UnsafePointer<CChar>, _ token: UnsafeMutablePointer<Int32>) -> UInt32
@_silgen_name("notify_set_state") private func notify_set_state(_ token: Int32, _ state: UInt64) -> UInt32
@_silgen_name("notify_post") private func notify_post(_ name: UnsafePointer<CChar>) -> UInt32

/// Plays each movement with real touches, to be filmed (simctl io recordVideo) and looked at frame by frame.

final class MotionTests: XCTestCase {
  private var app: XCUIApplication!

  override func setUp() {
    continueAfterFailure = false
    app = XCUIApplication()
    app.launchArguments = ["-frameLog", "motion", "-tryAddress", "http://127.0.0.1:4391", "-AppleLanguages", "(ko)", "-AppleLocale", "ko_KR"]
  }

  private func enter(_ session: String) {
    app.launchArguments += ["-trySession", session]
    app.launch()
    if app.buttons["번호 받기"].waitForExistence(timeout: 2) {
      app.buttons["번호 받기"].tap()
      _ = app.staticTexts["code"].waitForExistence(timeout: 5)
      post("/allow")
    }
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 15))
    usleep(1_500_000)
  }

  private func post(_ path: String, _ body: String = "") {
    var r = URLRequest(url: URL(string: "http://127.0.0.1:4392" + path)!)
    r.httpMethod = "POST"
    r.httpBody = Data(body.utf8)
    let done = expectation(description: path)
    URLSession.shared.dataTask(with: r) { _, _, _ in done.fulfill() }.resume()
    wait(for: [done], timeout: 10)
  }
  private func say(_ text: String, to title: String) { post("/send?to=" + title.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!, text) }
  private func at(_ x: Double, _ y: Double) -> XCUICoordinate { app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }

  /// With large letters it stands further up.
  private func reveal(_ what: XCUIElement) {
    for _ in 0..<4 where !(what.exists && what.isHittable) { at(0.5, 0.35).press(forDuration: 0.01, thenDragTo: at(0.5, 0.75), withVelocity: 600, thenHoldForDuration: 0.1) }
    usleep(400_000)
  }

  func testDrawer() {
    enter("쇼핑몰 결제 개편")
    reveal(app.staticTexts["고친 곳만 짧게 알려 주세요."].firstMatch)
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row'")).firstMatch
    // Slowly past the middle, a short slow pull that goes back, a flick, and closed by a flick.
    at(0.1, 0.5).press(forDuration: 0.05, thenDragTo: at(0.7, 0.5), withVelocity: 500, thenHoldForDuration: 0.2)
    XCTAssertTrue(row.waitForExistence(timeout: 2) && row.isHittable, "opens")
    usleep(500_000)
    at(0.95, 0.5).tap()
    usleep(700_000)
    XCTAssertFalse(row.isHittable, "closes when the page beside it is touched")
    at(0.1, 0.5).press(forDuration: 0.05, thenDragTo: at(0.35, 0.5), withVelocity: 300, thenHoldForDuration: 0.3)
    usleep(700_000)
    XCTAssertFalse(row.isHittable, "a short pull goes back")
    at(0.1, 0.5).press(forDuration: 0.01, thenDragTo: at(0.4, 0.5), withVelocity: 2500, thenHoldForDuration: 0)
    usleep(700_000)
    XCTAssertTrue(row.isHittable, "a flick opens")
    at(0.8, 0.5).press(forDuration: 0.01, thenDragTo: at(0.4, 0.5), withVelocity: 2500, thenHoldForDuration: 0)
    usleep(700_000)
    XCTAssertFalse(row.isHittable, "and closes")
    XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH '쇼핑몰 결제 개편'")).firstMatch.waitForExistence(timeout: 3), "the row under the finger is not opened by it")
    // The same over a line that can be touched in the conversation.
    let line = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '도구 180번'")).firstMatch
    let start = line.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5))
    start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 240, dy: 20)), withVelocity: 600, thenHoldForDuration: 0.1)
    usleep(700_000)
    XCTAssertTrue(row.isHittable, "opens from a line as well")
    at(0.95, 0.5).tap()
    usleep(700_000)
    XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH '모두 보기'")).firstMatch.exists, "without unfolding it")
  }

  /// Every time the page comes back, it is there again for those who cannot see it, and the drawer is not.
  func testThePageIsToldAgain() {
    enter("쇼핑몰 결제 개편")
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row'")).firstMatch
    let field = app.textViews["message"]
    for i in 0..<6 {
      at(0.1, 0.5).press(forDuration: 0.01, thenDragTo: at(0.4, 0.5), withVelocity: 2500, thenHoldForDuration: 0)
      XCTAssertTrue(row.waitForExistence(timeout: 2), "drawer \(i)")
      XCTAssertTrue(field.waitForNonExistence(timeout: 2), "page is put aside \(i)")
      at(0.8, 0.5).press(forDuration: 0.01, thenDragTo: at(0.4, 0.5), withVelocity: 2500, thenHoldForDuration: 0)
      let began = Date()
      XCTAssertTrue(field.waitForExistence(timeout: 3), "page \(i)")
      print("BACK \(i) \(Date().timeIntervalSince(began))")
      XCTAssertTrue(row.waitForNonExistence(timeout: 2), "drawer is gone \(i)")
    }
  }

  /// On its side, with an answer that is being written: neither is the conversation laid out anew (the log says so), nor
  /// does a touch go through to it while the page comes back.
  func testDrawerOnItsSide() {
    enter("장바구니 검토")
    XCUIDevice.shared.orientation = .landscapeLeft
    defer { XCUIDevice.shared.orientation = .portrait }
    usleep(1_200_000)
    say("글로 답해: 8000", to: "장바구니 검토")
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row'")).firstMatch
    for _ in 0..<2 {
      at(0.12, 0.5).press(forDuration: 0.05, thenDragTo: at(0.5, 0.5), withVelocity: 400, thenHoldForDuration: 0.2)
      XCTAssertTrue(row.waitForExistence(timeout: 2) && row.isHittable)
      at(0.9, 0.5).tap()
      usleep(800_000)
      XCTAssertFalse(row.isHittable)
    }
    XCTAssertTrue(app.textViews["message"].isHittable)
  }

  func testUnfold() {
    enter("쇼핑몰 결제 개편")
    let line = app.buttons.matching(NSPredicate(format: "label BEGINSWITH '도구 180번'")).firstMatch
    reveal(line)
    XCTAssertTrue(line.exists)
    let before = line.frame.minY
    line.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH '모두 보기'")).firstMatch.waitForExistence(timeout: 5))
    usleep(800_000)
    XCTAssertEqual(line.frame.minY, before, accuracy: 2, "the touched line stays under the finger")
    line.tap()
    usleep(900_000)
    XCTAssertEqual(line.frame.minY, before, accuracy: 2)
  }

  func testAllow() {
    var token: Int32 = 0
    _ = notify_register_check("com.apple.BiometricKit.enrollmentChanged", &token)
    _ = notify_set_state(token, 1)
    _ = notify_post("com.apple.BiometricKit.enrollmentChanged")
    let title = "사이트맵 오류"
    enter(title)
    say("허용 물어봐: npm test && git push origin main", to: title)
    XCTAssertTrue(app.buttons["allow"].waitForExistence(timeout: 15))
    usleep(700_000)
    app.buttons["allow"].tap()
    let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let ok = system.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["허용", "확인", "승인", "OK", "Allow"])).firstMatch
    if ok.waitForExistence(timeout: 2) { ok.tap() }
    usleep(900_000)
    _ = notify_post("com.apple.BiometricKit_Sim.pearl.match")
    XCTAssertTrue(app.staticTexts["실행했습니다: npm test && git push origin main"].waitForExistence(timeout: 10))
    XCTAssertFalse(app.buttons["allow"].exists)
    usleep(700_000)
  }

  func testLongPress() {
    enter("쇼핑몰 결제 개편")
    let mine = app.staticTexts["고친 곳만 짧게 알려 주세요."].firstMatch
    reveal(mine)
    XCTAssertTrue(mine.exists)
    mine.press(forDuration: 1)
    XCTAssertTrue(app.buttons["다시 보내기"].waitForExistence(timeout: 3))
    usleep(700_000)
    app.buttons["전체 복사"].tap()
    usleep(500_000)
    app.buttons["drawer"].tap()
    let row = app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label CONTAINS '글꼴 바꾸기'")).firstMatch
    for _ in 0..<8 where !(row.exists && row.frame.maxY < 700) { app.swipeUp(velocity: .slow) }
    row.press(forDuration: 1)
    XCTAssertTrue(app.buttons["이름 바꾸기"].waitForExistence(timeout: 3))
    usleep(700_000)
    app.buttons["이름 바꾸기"].tap()
    XCTAssertTrue(app.alerts.textFields.firstMatch.waitForExistence(timeout: 3))
    app.alerts.textFields.firstMatch.typeText(" 2")
    app.alerts.buttons["바꾸기"].tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label CONTAINS '글꼴 바꾸기 2'")).firstMatch.waitForExistence(timeout: 5))
    app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label CONTAINS '글꼴 바꾸기 2'")).firstMatch.press(forDuration: 1)
    app.buttons["보관"].tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'row' AND label CONTAINS '글꼴 바꾸기 2'")).firstMatch.waitForNonExistence(timeout: 5))
  }
}
