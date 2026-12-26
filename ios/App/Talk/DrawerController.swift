import SwiftUI
import UIKit

/// While a finger or a spring moves the page, what comes from the Mac waits: the screen is brought up to date when the
/// page has come to rest. Never for long, so that a finger that rests on the drawer does not hold the news back.
@MainActor enum Stillness {
  private static var since: Date?
  static let most = 1.2

  static func begin() { since = .now }
  static func end() { since = nil }

  static func rest() async {
    while let since, -since.timeIntervalSinceNow < most, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(24)) }
  }
}

/// The page over the drawer, each in a view of its own that is only pushed aside. Nothing in them is laid out or
/// evaluated for that, and once the finger is off, the system moves them without the app: an answer that is being
/// written meanwhile cannot make it stutter.
struct DrawerSpace<Page: View, Drawer: View>: UIViewControllerRepresentable {
  let handle: DrawerHandle
  @ViewBuilder let page: Page
  @ViewBuilder let drawer: Drawer

  func makeUIViewController(context: Context) -> DrawerController {
    let page = UIHostingController(rootView: page)
    // While the drawer is open the keyboard is its own: the page beside it does not go up with it.
    let made = DrawerController(page: page, drawer: UIHostingController(rootView: drawer)) { page.safeAreaRegions = $0 ? .all : .container }
    handle.controller = made
    return made
  }

  // What is in them watches the store by itself.
  func updateUIViewController(_ controller: DrawerController, context: Context) {}
}

/// To open and close it from inside the page or the drawer.
@MainActor final class DrawerHandle {
  fileprivate(set) weak var controller: DrawerController? { didSet { controller?.onOpen = onOpen } }
  /// A folder that was taken away on the Mac is not told of: the lists are read when they are looked at.
  var onOpen: () -> Void = {} { didSet { controller?.onOpen = onOpen } }
  var isOpen: Bool { controller?.opened ?? false }
  func open() { controller?.slide(true) }
  func close() { controller?.slide(false) }
}

final class DrawerController: UIViewController, UIGestureRecognizerDelegate {
  private let page: UIViewController, drawer: UIViewController
  private let hearsKeyboard: (Bool) -> Void
  private let front = UIView(), back = UIView()
  /// Takes the touches beside the drawer. It stays whole, and what is seen of it is a view of its own: one that has faded
  /// to nothing is passed over by touches, and it has done so for them as soon as the movement begins.
  private let shade = Shade(), dark = UIView()
  private final class Shade: UIView {
    var onActivate: () -> Void = {}
    // VoiceOver would touch its middle, which lies outside of the screen.
    override func accessibilityActivate() -> Bool { onActivate(); return true }
  }
  private let pan = UIPanGestureRecognizer()
  private let tick = UISelectionFeedbackGenerator()
  private(set) var opened = false
  var onOpen: () -> Void = {}
  /// Where the page was when the finger took it.
  private var from: CGFloat?
  /// Of the movement that runs: the end of an older one must not end it.
  private var round = 0
  private var width: CGFloat = 0
  /// The drawer comes from a step behind the page.
  private static let share: CGFloat = 0.25
  private static let darkest: CGFloat = 0.16

  private var margin: CGFloat = 0

  init(page: UIViewController, drawer: UIViewController, hearsKeyboard: @escaping (Bool) -> Void) {
    self.hearsKeyboard = hearsKeyboard
    self.page = page
    self.drawer = drawer
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { fatalError() }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = UIColor(Theme.side1)
    for (child, place) in [(drawer, back), (page, front)] {
      view.addSubview(place)
      addChild(child)
      child.view.backgroundColor = .clear
      place.addSubview(child.view)
      child.didMove(toParent: self)
    }
    dark.backgroundColor = Theme.inkUI
    dark.alpha = 0
    dark.isUserInteractionEnabled = false
    dark.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    shade.addSubview(dark)
    shade.isAccessibilityElement = true
    shade.accessibilityLabel = "대화로 돌아가기"
    shade.accessibilityTraits = .button
    shade.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(touchedPage)))
    shade.onActivate = { [weak self] in self?.slide(false) }
    front.addSubview(shade)
    pan.maximumNumberOfTouches = 1
    pan.delegate = self
    pan.addTarget(self, action: #selector(pulled))
    view.addGestureRecognizer(pan)
    settle()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let all = view.bounds
    let wide = min(all.width * 0.86, 380).rounded()
    guard front.bounds.size != all.size || wide != width || margin != view.safeAreaInsets.left else { return }
    width = wide
    margin = view.safeAreaInsets.left
    // Bounds and centre, since a frame means nothing while a transform is set.
    front.bounds = CGRect(origin: .zero, size: all.size)
    front.center = CGPoint(x: all.midX, y: all.midY)
    back.bounds = CGRect(x: 0, y: 0, width: wide, height: all.height)
    back.center = CGPoint(x: wide / 2, y: all.midY)
    page.view.frame = front.bounds
    shade.frame = front.bounds
    drawer.view.frame = back.bounds
    if from == nil { put(opened ? wide : 0) }
  }
  override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    view.setNeedsLayout()
  }

  // MARK: Movement

  private func put(_ x: CGFloat) {
    let behind = (x - width) * Self.share
    front.transform = CGAffineTransform(translationX: x, y: 0)
    back.transform = CGAffineTransform(translationX: behind, y: 0)
    keep(page, min(max(x, 0), margin))
    keep(drawer, margin > 0 ? behind : 0)
    dark.alpha = width > 0 ? Self.darkest * x / width : 0
  }

  /// On its side the phone has a margin to the left, of which a page that is pushed aside is told only what is left. For
  /// every point of the way the whole conversation was laid out anew; what is missing is put back, so that it never changes.
  private func keep(_ child: UIViewController, _ missing: CGFloat) {
    if child.additionalSafeAreaInsets.left != missing { child.additionalSafeAreaInsets.left = missing }
  }

  /// Also in the middle of a movement.
  private var shown: CGFloat { front.layer.presentation()?.affineTransform().tx ?? front.transform.tx }

  /// A movement begins: the drawer is there to be seen, and the page is not to be touched.
  private func begin() {
    round += 1
    back.isHidden = false
    shade.isHidden = false
    hurry(true)
    Stillness.begin()
  }

  /// To the eye it has arrived, and can be touched: the last point of a spring takes as long again as all before it.
  private func arrive() {
    drawer.view.isUserInteractionEnabled = opened
    shade.isHidden = !opened
    back.accessibilityElementsHidden = !opened
    page.view.accessibilityElementsHidden = opened
    hearsKeyboard(!opened)
    Stillness.end()
  }

  private func settle() {
    arrive()
    back.isHidden = !opened
    hurry(false)
  }

  /// `speed` of the finger in points a second: the page goes on with it, and does not swing over its end.
  func slide(_ open: Bool, speed: CGFloat = 0) {
    loadViewIfNeeded()
    if open { view.window?.endEditing(true) } else { drawer.view.endEditing(true) }
    let start = shown, to = open ? width : 0, way = to - start
    let turns = open != opened
    if turns {
      opened = open
      tick.selectionChanged()
      if open { onOpen() }
    }
    begin()
    let mine = round
    let push = abs(way) > 1 ? min(max(speed / way, 0), 12) : 0
    let done: (Bool) -> Void = { [weak self] _ in
      guard let self, round == mine else { return }
      settle()
    }
    // Of what is new on the page or in the drawer nothing must slide in on its own.
    UIView.performWithoutAnimation { view.layoutIfNeeded() }
    DispatchQueue.main.asyncAfter(deadline: .now() + Motion.drawer.seconds) { [weak self] in
      guard let self, round == mine else { return }
      arrive()
      if turns { UIAccessibility.post(notification: .screenChanged, argument: nil) }
    }
    if UIAccessibility.isReduceMotionEnabled {
      UIView.animate(withDuration: Motion.still.seconds, delay: 0, options: [.curveEaseOut, .allowUserInteraction, .beginFromCurrentState], animations: { self.put(to) }, completion: done)
    } else {
      UIView.animate(springDuration: Motion.drawer.seconds, bounce: 0, initialSpringVelocity: push, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState], animations: { self.put(to) }, completion: done)
    }
  }

  // Touched again on its way back, it is not held up by that.
  @objc private func touchedPage() { if opened { slide(false) } }

  /// The display goes to its full rate only when something asks for it, and while a finger pulls nothing else does.
  private var link: CADisplayLink?
  private func hurry(_ on: Bool) {
    guard on != (link != nil) else { return }
    link?.invalidate()
    link = nil
    guard on else { return }
    let made = CADisplayLink(target: Pace(), selector: #selector(Pace.tick))
    made.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    made.add(to: .main, forMode: .common)
    link = made
  }
  private final class Pace: NSObject { @objc func tick() {} }

  // MARK: The finger

  @objc private func pulled() {
    switch pan.state {
    case .began, .changed:
      let moved = pan.translation(in: view).x
      if from == nil {
        // Caught in the middle of its way, it stops under the finger.
        let x = shown
        // First the count, so that the end of the movement that is stopped here is not taken for its arrival.
        begin()
        for part in [front, back, dark] { part.layer.removeAllAnimations() }
        from = x - moved
        tick.prepare()
      }
      // As long as it moves, and not only for the first moment.
      Stillness.begin()
      if let from { put(min(max(from + moved, 0), width)) }
    case .ended, .cancelled, .failed:
      guard from != nil else { return }
      let speed = pan.state == .ended ? pan.velocity(in: view).x : 0
      from = nil
      slide(abs(speed) > 250 ? speed > 0 : front.transform.tx > width / 2, speed: speed)
    default: break
    }
  }

  /// From the left half of the screen, like the web app, while code and tables on the right still scroll.
  func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
    guard recognizer === pan else { return true }
    let way = pan.velocity(in: view), x = shown
    guard abs(way.x) > 1.6 * abs(way.y), way.x > 0 ? x < width - 1 : x > 1 else { return false }
    let now = pan.location(in: view), moved = pan.translation(in: view)
    let start = CGPoint(x: now.x - moved.x, y: now.y - moved.y)
    // Code or a table that was moved aside goes back first.
    var under = view.hitTest(start, with: nil)
    while let at = under {
      if let scroll = at as? UIScrollView, way.x > 0, scroll.contentSize.width > scroll.bounds.width + 1, scroll.contentOffset.x > 1 { return false }
      under = at.superview
    }
    return x > 1 || start.x < width * 0.6
  }

  /// Code and tables wait for the short moment in which it shows whether this is a pull: at their beginning they would
  /// take it for themselves and only bounce.
  func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
    guard recognizer === pan, let scroll = other.view as? UIScrollView, other === scroll.panGestureRecognizer else { return false }
    return scroll.contentSize.width > scroll.bounds.width + 1
  }

  // The phone's back gesture for those who cannot see the page beside the drawer.
  override func accessibilityPerformEscape() -> Bool {
    guard opened else { return false }
    slide(false)
    return true
  }
}
