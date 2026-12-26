import XCTest

/// What is written in the field and the buttons beside it stand on one middle. Measured on the picture and not on the
/// frames: a frame is in the middle also when the letters in it are not.
final class MiddleTests: XCTestCase {
  private var app: XCUIApplication!

  func testSmallLetters() throws { try measure("UICTContentSizeCategoryXS") }
  func testUsualLetters() throws { try measure("UICTContentSizeCategoryL") }
  func testLargeLetters() throws { try measure("UICTContentSizeCategoryXXXL") }

  private func measure(_ size: String) throws {
    continueAfterFailure = false
    app = XCUIApplication()
    app.launchArguments = ["-tryAddress", "http://127.0.0.1:4391", "-trySession", "지난 작업 11", "-AppleLanguages", "(ko)", "-AppleLocale", "ko_KR", "-UIPreferredContentSizeCategoryName", size]
    app.launch()
    if app.buttons["번호 받기"].waitForExistence(timeout: 4) {
      app.buttons["번호 받기"].tap()
      XCTAssertTrue(app.staticTexts["code"].waitForExistence(timeout: 5))
      try post("/allow")
    }
    let field = app.textViews["message"], plus = app.buttons["photos"], send = app.buttons["send"]
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    usleep(1_200_000)
    // At rest.
    var at = picture("rest")
    XCTAssertEqual(try ink(at, field.frame), try ink(at, plus.frame), accuracy: 1, "the hint and the plus")
    // At rest while it works: nothing is written and the button to stop stands there.
    try post("/send?to=\("지난 작업 11".addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)", "도구: 14000 | npm run measure")
    XCTAssertTrue(send.waitForExistence(timeout: 8))
    usleep(900_000)
    at = picture("works")
    let hint = try ink(at, field.frame)
    XCTAssertEqual(hint, try ink(at, plus.frame), accuracy: 1, "the hint and the plus while it works")
    XCTAssertEqual(hint, send.frame.midY, accuracy: 1, "the hint and the button to stop")
    // Open: the first letters stand where the hint stood.
    field.tap()
    usleep(1_200_000)
    let top = field.frame.minY
    let open = try ink(picture("open"), field.frame, skipping: 4) - top
    field.typeText("하는 일에 덧붙일 말")
    usleep(700_000)
    XCTAssertEqual(try ink(picture("written"), field.frame, upTo: 0.8) - field.frame.minY, open, accuracy: 1, "what is written and the hint before it")
    for _ in 0..<12 { field.typeText(XCUIKeyboardKey.delete.rawValue) }
  }

  private func post(_ path: String, _ body: String = "") throws {
    var r = URLRequest(url: URL(string: "http://127.0.0.1:4392" + path)!)
    r.httpMethod = "POST"
    r.httpBody = Data(body.utf8)
    let done = expectation(description: path)
    URLSession.shared.dataTask(with: r) { _, _, _ in done.fulfill() }.resume()
    wait(for: [done], timeout: 10)
  }

  private func picture(_ name: String) -> CGImage {
    let shot = XCUIScreen.main.screenshot(), a = XCTAttachment(screenshot: shot)
    a.name = name
    a.lifetime = .keepAlways
    add(a)
    return shot.image.cgImage!
  }

  /// The middle, in points, between the highest and the lowest row that has something drawn in it. `skipping`: points at
  /// the left where the cursor stands; `upTo`: the part of the width that is looked at.
  private func ink(_ image: CGImage, _ frame: CGRect, skipping: CGFloat = 0, upTo: CGFloat = 1) throws -> CGFloat {
    let scale = CGFloat(image.width) / app.frame.width
    let part = CGRect(x: (frame.minX + skipping) * scale, y: frame.minY * scale, width: (frame.width * upTo - skipping) * scale, height: frame.height * scale).integral
    let cut = try XCTUnwrap(image.cropping(to: part)), wide = cut.width, high = cut.height
    var pixels = [UInt8](repeating: 0, count: wide * high)
    let context = try XCTUnwrap(CGContext(data: &pixels, width: wide, height: high, bitsPerComponent: 8, bytesPerRow: wide, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
    context.draw(cut, in: CGRect(x: 0, y: 0, width: wide, height: high))
    let ground = Int(pixels[wide * 2 + wide - 3])
    let rows = (0..<high).filter { y in (0..<wide).contains { abs(Int(pixels[y * wide + $0]) - ground) > 60 } }
    let first = try XCTUnwrap(rows.first, "nothing is drawn there"), last = try XCTUnwrap(rows.last)
    return part.minY / scale + CGFloat(first + last + 1) / 2 / scale
  }
}
