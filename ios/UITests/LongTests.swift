import XCTest

/// Handling the conversation of 2000 turns while FrameLog counts late frames. Read the logs with scripts/ios-frames.py.
final class LongTests: XCTestCase {
  private let title = "쇼핑몰 결제 개편"

  private func open(_ name: String) -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-tryAddress", "http://127.0.0.1:4391", "-trySession", title, "-frameLog", name, "-AppleLanguages", "(ko)"]
    app.launch()
    if app.buttons["번호 받기"].waitForExistence(timeout: 3) { app.buttons["번호 받기"].tap(); _ = app.staticTexts["code"].waitForExistence(timeout: 5); allow() }
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 15))
    usleep(1_500_000)
    return app
  }

  /// The server was started anew and does not know this phone.
  private func allow() {
    var r = URLRequest(url: URL(string: "http://127.0.0.1:4392/allow")!)
    r.httpMethod = "POST"
    let done = expectation(description: "allowed")
    URLSession.shared.dataTask(with: r) { _, _, _ in done.fulfill() }.resume()
    wait(for: [done], timeout: 5)
  }

  private func say(_ text: String) {
    var r = URLRequest(url: URL(string: "http://127.0.0.1:4392/send?to=" + title.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)!)
    r.httpMethod = "POST"
    r.httpBody = Data(text.utf8)
    let done = expectation(description: "sent")
    URLSession.shared.dataTask(with: r) { _, _, _ in done.fulfill() }.resume()
    wait(for: [done], timeout: 5)
  }

  private func at(_ app: XCUIApplication, _ x: Double, _ y: Double) -> XCUICoordinate { app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }

  func testScroll() {
    let app = open("scroll")
    let from = at(app, 0.5, 0.25), to = at(app, 0.5, 0.95)
    for _ in 0..<18 { from.press(forDuration: 0.01, thenDragTo: to, withVelocity: 3500, thenHoldForDuration: 0) }
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "scrolled"
    shot.lifetime = .keepAlways
    add(shot)
  }

  func testAnswer() {
    _ = open("answer")
    say("글로 답해: 8000")
    usleep(10_000_000)
  }

  func testTypeWhileAnAnswerComes() {
    let app = open("type")
    app.textViews["message"].tap()
    say("글로 답해: 9000")
    app.textViews["message"].typeText("the quick brown fox jumps over the lazy dog again and again")
  }

  /// The drawer, the keyboard and a picture, all while an answer is being written.
  func testEverythingWhileAnAnswerComes() {
    let app = open("all")
    say("글로 답해: 14000")
    for _ in 0..<2 {
      at(app, 0.1, 0.5).press(forDuration: 0.01, thenDragTo: at(app, 0.6, 0.5), withVelocity: 1500, thenHoldForDuration: 0)
      usleep(500_000)
      at(app, 0.8, 0.5).press(forDuration: 0.01, thenDragTo: at(app, 0.2, 0.5), withVelocity: 1500, thenHoldForDuration: 0)
      usleep(500_000)
    }
    app.textViews["message"].tap()
    usleep(700_000)
    at(app, 0.5, 0.35).press(forDuration: 0.01, thenDragTo: at(app, 0.5, 0.95), withVelocity: 1200, thenHoldForDuration: 0)
    usleep(700_000)
    app.buttons["photos"].tap()
    app.buttons["사진"].tap()
    let first = app.images.matching(NSPredicate(format: "label BEGINSWITH '사진' OR label BEGINSWITH 'Photo'")).firstMatch
    XCTAssertTrue(first.waitForExistence(timeout: 10))
    first.tap()
    for name in ["추가", "완료", "Add"] where app.buttons[name].exists { app.buttons[name].tap(); break }
    XCTAssertTrue(app.buttons["사진 빼기"].waitForExistence(timeout: 10))
  }
}
