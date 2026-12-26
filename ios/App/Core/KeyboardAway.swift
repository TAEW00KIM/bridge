import UIKit

/// A touch beside everything puts the keyboard away, on every page alike; what was written stays. One for the whole
/// window, sheets and questions included. It can stop no other touch: whatever is pressed in a page is pressed at once,
/// and has it before this.
@MainActor final class KeyboardAway: UITapGestureRecognizer, UIGestureRecognizerDelegate {
  /// The field of a conversation, and where on the screen its box begins. All from there down to the keyboard is one bar
  /// with pictures and buttons, and nothing beside it.
  static weak var bar: UIView?
  static var barTop: CGFloat = 0
  /// What is written in. The box that is drawn around it, with its sign, belongs to it as well.
  private weak var field: UIView?
  private static let box = CGSize(width: 44, height: 14)

  static func attach(to view: UIView?) {
    guard let view, !(view.gestureRecognizers ?? []).contains(where: { $0 is KeyboardAway }) else { return }
    let one = KeyboardAway()
    one.addTarget(one, action: #selector(touched))
    one.delegate = one
    one.cancelsTouchesInView = false
    view.addGestureRecognizer(one)
    for began in [UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification] {
      NotificationCenter.default.addObserver(one, selector: #selector(began(_:)), name: began, object: nil)
    }
  }

  @objc private func began(_ note: Notification) { field = note.object as? UIView }
  @objc private func touched() { view?.endEditing(true) }

  override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }

  func gestureRecognizer(_ tap: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    let place = touch.location(in: nil)
    if let bar = Self.bar, bar.isFirstResponder { if place.y >= Self.barTop { return false } }
    else if let field, field.window != nil, field.convert(field.bounds, to: nil).insetBy(dx: -Self.box.width, dy: -Self.box.height).contains(place) { return false }
    var at = touch.view
    while let one = at {
      // Fields, their loupe and cursor, switches, the buttons of the bars.
      if one is UIControl || one is any UITextInput { return false }
      at = one.superview
    }
    return true
  }
}
