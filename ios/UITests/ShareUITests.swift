import XCTest

/// From the share sheet of another app to a session on the Mac.
final class ShareUITests: XCTestCase {
  func testALinkFromSafari() throws {
    continueAfterFailure = false
    // The app is opened once: it knows the Mac then, and has the key.
    let app = XCUIApplication()
    app.launchArguments = ["-tryAddress", "http://127.0.0.1:4391", "-trySession", "글꼴 바꾸기", "-AppleLanguages", "(ko)", "-AppleLocale", "ko_KR"]
    app.launch()
    if app.buttons["번호 받기"].waitForExistence(timeout: 4) {
      app.buttons["번호 받기"].tap()
      XCTAssertTrue(app.staticTexts["code"].waitForExistence(timeout: 5))
      _ = try post("/allow")
    }
    XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 10))
    usleep(1_000_000)
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.launch()
    safari.open(URL(string: "http://127.0.0.1:4392/state?share")!)
    usleep(2_500_000)
    let share = safari.buttons.matching(NSPredicate(format: "identifier == 'ShareButton' OR label IN %@", ["공유", "Share"])).firstMatch
    if !share.waitForExistence(timeout: 5) {
      safari.buttons.matching(NSPredicate(format: "label IN %@", ["더 보기", "More", "페이지 메뉴", "Page Menu"])).firstMatch.tap()
    }
    shot("safari")
    share.tap()
    let bridge = safari.descendants(matching: .any).matching(NSPredicate(format: "label == '브릿지'")).firstMatch
    XCTAssertTrue(bridge.waitForExistence(timeout: 8))
    shot("share-sheet")
    bridge.tap()
    let send = safari.buttons["shareSend"]
    XCTAssertTrue(send.waitForExistence(timeout: 12))
    let words = safari.descendants(matching: .any).matching(identifier: "shareWords").firstMatch
    XCTAssertTrue((words.value as? String ?? "").contains("127.0.0.1:4392"))
    XCTAssertTrue(safari.buttons["shareTarget"].label.contains("글꼴 바꾸기"))
    shot("share")
    // A touch beside puts the keyboard away here too, and the words stay.
    words.tap()
    let keyboard = safari.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
    usleep(700_000)
    safari.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.42)).tap()
    XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
    XCTAssertTrue((words.value as? String ?? "").contains("127.0.0.1:4392"))
    send.tap()
    let end = Date().addingTimeInterval(10)
    var last = ""
    while !last.contains("/state?share"), Date() < end { last = String(decoding: try post("/turns?n=2&of=\("글꼴 바꾸기".addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)"), as: UTF8.self).replacingOccurrences(of: "\\/", with: "/"); usleep(300_000) }
    XCTAssertTrue(last.contains("/state?share"), last)
    XCTAssertTrue(send.waitForNonExistence(timeout: 5))
  }

  private func post(_ path: String) throws -> Data {
    var r = URLRequest(url: URL(string: "http://127.0.0.1:4392" + path)!)
    r.httpMethod = "POST"
    let done = expectation(description: path)
    nonisolated(unsafe) var got = Data()
    URLSession.shared.dataTask(with: r) { data, _, _ in got = data ?? Data(); done.fulfill() }.resume()
    wait(for: [done], timeout: 10)
    return got
  }
  private func shot(_ name: String) {
    let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    a.name = name
    a.lifetime = .keepAlways
    add(a)
  }
}
