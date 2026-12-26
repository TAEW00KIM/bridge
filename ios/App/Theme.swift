import SwiftUI
import UIKit

/// The colours of the web app (src/styles.css), so that both look like one product.
enum Theme {
  static let paper = color(0xFAF9F5, 0x1B1A18)
  static let soft = color(0xF1EFE7, 0x2C2B28)
  /// The drawer, a step behind the page.
  static let side1 = color(0xF1EFE7, 0x141311)
  static let pressed = color(0xE4E0D4, 0x2C2B28)
  static let field = color(0xFFFFFF, 0x262522)
  static let mine = color(0xEDEAE0, 0x35332F)
  static let line = color(0xE3E0D6, 0x363430)
  static let ink = color(0x1F1E1C, 0xF4F2EC)
  static let text2 = color(0x5C5952, 0xC9C5BC)
  static let text3 = color(0x6E6B63, 0x959086)
  static let accent = color(0xB9552F, 0xE08262)
  static let danger = color(0xC53A31, 0xF87171)
  /// Behind lines that came and went in a change.
  static let added = color(0xE3EFDD, 0x22301F)
  static let gone = color(0xF7E3DE, 0x3A2320)

  static let side = Space.page
  static let radius = Radius.button

  static let inkUI = UIColor(ink)

  private static func color(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(UIColor { t in
      let v = t.userInterfaceStyle == .dark ? dark : light
      return UIColor(red: CGFloat(v >> 16 & 255) / 255, green: CGFloat(v >> 8 & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
    })
  }
}

/// Buttons with square-cut corners: the filled one goes on, the plain one does not.
struct BlockButton: ButtonStyle {
  var filled = false
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(Letters.action)
      .foregroundStyle(filled ? Theme.paper : Theme.ink)
      .multilineTextAlignment(.center)
      .padding(.horizontal, 14).padding(.vertical, 8)
      .frame(maxWidth: .infinity, minHeight: 48)
      .background(filled ? Theme.ink : Theme.soft, in: .rect(cornerRadius: Theme.radius))
      .opacity(!enabled ? 0.4 : configuration.isPressed ? 0.7 : 1)
      .contentShape(.rect)
  }
}

enum Say {
  static func day(_ d: Date) -> String {
    if Calendar.current.isDateInToday(d) { return "오늘" }
    if Calendar.current.isDateInYesterday(d) { return "어제" }
    return d.formatted(.dateTime.locale(Locale(identifier: "ko_KR")).month().day().weekday(.wide))
  }

  /// The start of an answer without the marks of its form: the server cuts it without reading them.
  static func plain(_ s: String) -> String { s.replacing(/[*`#]+/, with: "").trimmingCharacters(in: .whitespaces) }

  /// "방금", "12분", "3시간", "어제", "12/20"
  static func ago(_ d: Date, now: Date = .now) -> String {
    let s = now.timeIntervalSince(d)
    if s < 60 { return "방금" }
    if s < 3600 { return "\(Int(s / 60))분 전" }
    if Calendar.current.isDate(d, inSameDayAs: now) { return "\(Int(s / 3600))시간 전" }
    if Calendar.current.isDateInYesterday(d) { return "어제" }
    let c = Calendar.current.dateComponents([.month, .day], from: d)
    return "\(c.month ?? 0)/\(c.day ?? 0)"
  }
}
