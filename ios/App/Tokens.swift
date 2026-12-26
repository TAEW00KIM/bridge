import SwiftUI

// Sizes, corners and movements of the app; the colours stand in Theme.swift. scripts/ios-design.mjs reads both files and
// makes the design page from them, so every value stays a plain number on a line of its own.

enum Space {
  /// From the edge of the screen to the text.
  static let page: CGFloat = 16
  /// From the edge of the screen to the message field.
  static let float: CGFloat = 10
  /// Between rows of an answer.
  static let row: CGFloat = 14
  /// Before a message of the user.
  static let turn: CGFloat = 30
  /// Added between lines of an answer.
  static let line: CGFloat = 5
  /// The least a finger is given.
  static let touch: CGFloat = 44
}

/// The system's own sizes, so that all of them grow with the size set on the phone.
enum Letters {
  static let title = Font.title3.weight(.semibold)
  static let heading = Font.headline
  static let answer = Font.body
  static let action = Font.body.weight(.semibold)
  static let label = Font.subheadline
  static let link = Font.subheadline.weight(.semibold)
  static let meta = Font.footnote
  static let command = Font.system(.subheadline, design: .monospaced)
  static let code = Font.system(.footnote, design: .monospaced)
}

enum Radius {
  static let composer: CGFloat = 24
  static let mine: CGFloat = 18
  static let button: CGFloat = 12
  static let code: CGFloat = 10

  /// A curve inside another keeps the same middle.
  static func inside(_ outer: CGFloat, by inset: CGFloat) -> CGFloat { max(outer - inset, 0) }
}

/// Every movement says where something came from or went. None is waited for.
enum Motion {
  /// The field opens where it was touched and closes when it is left empty.
  static let composer = Step(0.26, .smooth)
  /// The words go up from the field to their place in the conversation.
  static let send = Step(0.32, .smooth)
  /// Sending becomes stopping, at the same place.
  static let swap = Step(0.18, .out)
  /// The drawer goes on from where the finger left it.
  static let drawer = Step(0.30, .smooth)
  /// A request that was answered leaves, the next one comes up.
  static let ask = Step(0.28, .smooth)
  /// What was folded opens below the line that was touched.
  static let unfold = Step(0.24, .smooth)
  /// In place of all others when the phone is asked for less movement.
  static let still = Step(0.12, .out)

  struct Step: Equatable {
    enum Curve { case smooth, out }
    let seconds: Double
    let curve: Curve
    init(_ seconds: Double, _ curve: Curve) { self.seconds = seconds; self.curve = curve }
    /// Neither swings over its end.
    var animation: Animation { curve == .smooth ? .smooth(duration: seconds) : .easeOut(duration: seconds) }
    func animation(still: Bool) -> Animation { still ? Motion.still.animation : animation }
  }
}
