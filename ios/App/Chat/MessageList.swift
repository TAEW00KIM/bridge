import SwiftUI
import UIKit

/// The rows of a conversation in a UICollectionView. A LazyVStack does not hold its place while it is scrolled: older
/// turns put above pushed what was being read away, and a fling ran up to the first message of all (measured 12/24).
/// The rows themselves are SwiftUI.
struct MessageList: UIViewRepresentable {
  let settled: [ChatRow]
  let tail: [ChatRow]
  let client: BridgeClient
  let actions: ChatActions
  let place: ListPlace
  /// Covered by the bars and the keyboard.
  var covered = EdgeInsets()
  /// The list begins this far above the screen. When the keyboard or a request pushes the page up, the system takes away
  /// at once what will be out of its frame, while it is still seen on its way there.
  static let over: CGFloat = 360
  let onNearTop: () -> Void

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> ListView {
    let view = ListView(frame: .zero, collectionViewLayout: RowsLayout())
    view.backgroundColor = .clear
    view.alwaysBounceVertical = true
    view.keyboardDismissMode = .interactive
    view.contentInsetAdjustmentBehavior = .never
    view.allowsSelection = false
    // The bars fade the text themselves. The blur the system puts there is worked out anew for every frame in which the
    // page is pushed aside, and lies over 402 x 462 points.
    for edge in [view.topEdgeEffect, view.bottomEdgeEffect, view.leftEdgeEffect, view.rightEdgeEffect] { edge.isHidden = true }
    view.accessibilityIdentifier = "messages"
    context.coordinator.attach(view)
    return view
  }

  func updateUIView(_ view: ListView, context: Context) {
    #if DEBUG
      FrameLog.note("list")
    #endif
    // Read first: a request that goes and the line it leads to come in one, and what is seen then is already forgotten.
    let stood = context.coordinator.seen(view)
    // Moves with the field or the keyboard that covers it.
    context.animate { context.coordinator.cover(view, UIEdgeInsets(top: covered.top, left: 0, bottom: covered.bottom, right: 0)) }
    context.coordinator.update(self, from: stood)
  }

  static func dismantleUIView(_ view: ListView, coordinator: Coordinator) { coordinator.land() }

  @MainActor final class Coordinator: NSObject, UICollectionViewDelegate {
    private var now: MessageList
    private weak var view: ListView?
    private var source: UICollectionViewDiffableDataSource<Int, String>!
    private var rows: [String: ChatRow] = [:]
    private var ids: [String] = []

    init(_ list: MessageList) { now = list }

    func attach(_ view: ListView) {
      self.view = view
      view.delegate = self
      let cell = UICollectionView.CellRegistration<RowCell, String> { [weak self] cell, _, id in
        guard let self, let row = rows[id] else { return }
        // Not the alpha of the cell itself: the layout sets that anew.
        cell.contentView.alpha = flight?.id == id ? 0 : 1
        cell.contentConfiguration = UIHostingConfiguration {
          ChatRowView(row: row, actions: now.actions).equatable()
            .id(id)
            .padding(.leading, Theme.side + now.covered.leading).padding(.trailing, Theme.side + now.covered.trailing)
            .environment(\.bridgeClient, now.client)
        }
        .margins(.all, 0)
      }
      source = UICollectionViewDiffableDataSource(collectionView: view) { view, path, id in view.dequeueConfiguredReusableCell(using: cell, for: path, item: id) }
      view.onLayout = { [weak self, weak view] in
        guard let self, let view else { return }
        // On its side the lines are longer: what was at the top of the screen is there again.
        if let layout = view.collectionViewLayout as? RowsLayout, let held = layout.held {
          layout.held = nil
          if !now.place.follows, let y = layout.y(of: held.id) { view.contentOffset.y = min(max(y + held.into - MessageList.over, top), end) }
        }
        pinned()
      }
      now.place.toEnd = { [weak self] animated in self?.toEnd(animated) }
      update(now, first: true)
    }

    func update(_ list: MessageList, from stood: CGFloat = 0, first: Bool = false) {
      let turned = now.covered.leading != list.covered.leading || now.covered.trailing != list.covered.trailing
      now = list
      guard let view, let layout = view.collectionViewLayout as? RowsLayout else { return }
      if turned {
        layout.forget()
        #if DEBUG
          FrameLog.note("turned")
        #endif
      }
      var changed: [String] = []
      var next: [String] = []
      next.reserveCapacity(list.settled.count + list.tail.count)
      var found: [String: ChatRow] = [:]
      found.reserveCapacity(next.capacity)
      for row in list.settled + list.tail where found[row.id] == nil {
        next.append(row.id)
        found[row.id] = row
        if let old = rows[row.id], turned || old != row { changed.append(row.id) }
      }
      rows = found
      if next == ids {
        guard !changed.isEmpty else { return }
        var snapshot = source.snapshot()
        snapshot.reconfigureItems(changed)
        UIView.performWithoutAnimation { source.apply(snapshot, animatingDifferences: false) }
        aim()
        return
      }
      // What is at the top of the screen stays there, whatever comes above it.
      let anchor = layout.anchor(at: view.contentOffset.y + MessageList.over)
      #if DEBUG
        let cell = anchor.flatMap { a in ids.firstIndex(of: a.id) }.flatMap { view.cellForItem(at: IndexPath(item: $0, section: 0)) }
        let above = cell.map { $0.frame.minY - view.contentOffset.y }
        let had = ids.count
        defer {
          view.layoutIfNeeded()
          if let anchor, let above, let i = next.firstIndex(of: anchor.id), let after = view.cellForItem(at: IndexPath(item: i, section: 0)) {
            FrameLog.note("rows \(had) to \(next.count) moved \(Int((after.frame.minY - view.contentOffset.y - above).rounded())) follows \(now.place.follows)")
          }
        }
      #endif
      let kept = Set(ids)
      let was = now.place.follows ? stood : view.contentOffset.y
      var glide: CGFloat?
      let sent = now.place.launch == nil ? nil : next.last { id in !kept.contains(id) && { if case .outgoing = found[id]?.kind { true } else { false } }() }
      if let line = now.place.unfolding, line.until < .now || !kept.symmetricDifference(next).allSatisfy({ Self.isBelow($0, line.row) }) { now.place.unfolding = nil }
      let lower = now.place.unfolding.flatMap { line in ids.firstIndex(of: line.row) }.flatMap { view.layoutAttributesForItem(at: IndexPath(item: $0, section: 0))?.frame.maxY }
      let before = lower.map { Folding(view, below: $0) }
      ids = next
      layout.ids = next
      var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
      snapshot.appendSections([0])
      snapshot.appendItems(next)
      snapshot.reconfigureItems(changed.filter { kept.contains($0) })
      if now.place.unfolding != nil, let edge = lower, let before {
        return fold(below: edge, from: was, before) { self.source.apply(snapshot, animatingDifferences: false) }
      }
      UIView.performWithoutAnimation {
        source.apply(snapshot, animatingDifferences: false)
        view.layoutIfNeeded()
        if now.place.follows {
          pinned()
          // Room is made for what came below; the page does not jump to it.
          let goal = view.contentOffset.y
          if !first, !kept.isEmpty, sent == nil, !UIAccessibility.isReduceMotionEnabled, abs(goal - was) > 0.5, abs(goal - was) < view.bounds.height {
            for key in view.layer.animationKeys() ?? [] where key.hasPrefix("bounds") { view.layer.removeAnimation(forKey: key) }
            view.contentOffset.y = was
            glide = goal
          }
        } else if let anchor, let y = layout.y(of: anchor.id) {
          // Assigned, not set with setContentOffset: a fling goes on from the new place.
          let to = y + anchor.into - MessageList.over
          if abs(to - view.contentOffset.y) > 0.5 { view.contentOffset.y = to }
        }
      }
      if !now.place.follows, end - view.contentOffset.y > 40, !Set(next.suffix(3)).isSubset(of: kept) { now.place.fresh = true }
      if let sent { fly(sent, from: was) } else {
        if let glide { UIView.animate(withDuration: Self.follow, delay: 0, options: Self.goesOn) { view.contentOffset.y = glide } }
        aim()
      }
    }

    private static let follow = 0.22
    private static let goesOn: UIView.AnimationOptions = [.curveEaseOut, .allowUserInteraction, .beginFromCurrentState]

    // MARK: What was done, below its line

    /// Of the lines that open below this one; a message or an answer that comes meanwhile is not.
    private static func isBelow(_ id: String, _ line: String) -> Bool {
      let turn = line.dropLast("tools".count)
      return id.hasPrefix(turn) && ["step-", "allsteps", "thought", "nosteps"].contains { id.dropFirst(turn.count).hasPrefix($0) }
    }

    /// What stood below the touched line before it opened or closed.
    @MainActor private struct Folding {
      let height: CGFloat
      let below: UIView?
      init(_ view: ListView, below edge: CGFloat) {
        height = view.contentSize.height
        let shown = CGRect(x: 0, y: edge, width: view.bounds.width, height: max(view.bounds.maxY - edge, 0))
        below = shown.height > 1 ? view.resizableSnapshotView(from: shown, afterScreenUpdates: false, withCapInsets: .zero) : nil
        below?.frame = shown
      }
    }

    /// Opening: what was below goes down like a curtain and leaves the new lines standing. Closing: it comes up over
    /// them. The touched line stays under the finger, and nothing is ever seen through something else.
    private func fold(below edge: CGFloat, from was: CGFloat, _ before: Folding, _ apply: () -> Void) {
      guard let view else { return apply() }
      now.place.follows = false
      UIView.performWithoutAnimation {
        apply()
        view.layoutIfNeeded()
        view.contentOffset.y = min(max(was, top), end)
        view.layoutIfNeeded()
      }
      let to = view.contentOffset.y
      let grown = view.contentSize.height - before.height
      now.place.follows = end - to < 40 && grown < 0
      guard !UIAccessibility.isReduceMotionEnabled, abs(grown) > 1, let old = before.below else { return }
      let curtain = UIView(frame: old.frame)
      curtain.clipsToBounds = true
      curtain.backgroundColor = UIColor(Theme.paper)
      curtain.isUserInteractionEnabled = false
      curtain.layer.zPosition = 1
      old.frame = curtain.bounds
      curtain.addSubview(old)
      view.addSubview(curtain)
      let step = UIViewPropertyAnimator(duration: Motion.unfold.seconds, curve: .easeOut)
      if grown > 0 {
        step.addAnimations { curtain.frame.origin.y += grown }
      } else {
        // The old lines are cut off from below by what comes up.
        curtain.frame.size.height = min(-grown, curtain.frame.height)
        let rows = view.visibleCells.filter { $0.frame.minY >= edge - 1 }
        UIView.performWithoutAnimation {
          view.contentOffset.y = was
          for row in rows { row.transform = CGAffineTransform(translationX: 0, y: -grown) }
        }
        step.addAnimations {
          view.contentOffset.y = to
          curtain.frame.size.height = 0
          for row in rows { row.transform = .identity }
        }
      }
      step.addCompletion { _ in curtain.removeFromSuperview() }
      step.startAnimation()
    }

    // MARK: Sending

    private var flight: (id: String, view: UIView)?

    /// The words leave the field where they were written and come to rest in their row, while the conversation makes
    /// room for them. A copy above everything does it: the row itself lies behind the field.
    private func fly(_ id: String, from was: CGFloat) {
      guard let field = now.place.launch, let view, let window = view.window, let i = ids.firstIndex(of: id), case .outgoing(let out)? = rows[id]?.kind else { return }
      now.place.launch = nil
      land()
      guard !UIAccessibility.isReduceMotionEnabled, let cell = view.cellForItem(at: IndexPath(item: i, section: 0)), let copy = cell.snapshotView(afterScreenUpdates: true) else { return }
      let target = view.convert(cell.frame, to: window)
      let font = UIFont.preferredFont(forTextStyle: .body)
      let most = cell.bounds.width - now.covered.leading - now.covered.trailing - 2 * Space.page - 52 - 32
      let words = (out.text as NSString).boundingRect(with: CGSize(width: most, height: .greatestFiniteMagnitude), options: .usesLineFragmentOrigin, attributes: [.font: font], context: nil)
      let left = target.maxX - now.covered.trailing - Space.page - 16 - ceil(words.width)
      let top = target.maxY - 12 - ceil(words.height)
      copy.frame = target.offsetBy(dx: field.minX - left, dy: field.minY + 11 - top)
      copy.isUserInteractionEnabled = false
      window.addSubview(copy)
      cell.contentView.alpha = 0
      flight = (id, copy)
      let step = Motion.send
      let goal = view.contentOffset.y
      view.contentOffset.y = was
      UIView.animate(withDuration: step.seconds, delay: 0, usingSpringWithDamping: 1, initialSpringVelocity: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        view.contentOffset.y = goal
        copy.frame = target
      }
      landing = CACurrentMediaTime() + step.seconds
      landLater()
    }

    private var landing = 0.0
    private func landLater() {
      let due = landing
      DispatchQueue.main.asyncAfter(deadline: .now() + max(due - CACurrentMediaTime(), 0)) { [weak self] in if self?.landing == due { self?.land() } }
    }

    /// Its place has moved while it was on its way: an answer that came at once, a field that became lower.
    private func aim() {
      guard let flight, let view, let window = view.window, let i = ids.firstIndex(of: flight.id), let place = view.layoutAttributesForItem(at: IndexPath(item: i, section: 0)) else { return }
      let to = view.convert(place.frame, to: window)
      guard abs(to.minY - flight.view.frame.minY) > 0.5 else { return }
      UIView.animate(withDuration: Self.follow, delay: 0, options: Self.goesOn) { flight.view.frame = to }
      landing = max(landing, CACurrentMediaTime() + Self.follow)
      landLater()
    }

    func land() {
      guard let done = flight else { return }
      flight = nil
      if let i = ids.firstIndex(of: done.id), let cell = view?.cellForItem(at: IndexPath(item: i, section: 0)) { cell.contentView.alpha = 1 }
      done.view.removeFromSuperview()
    }

    /// Where the list stands on the screen at this moment. While it makes room for a request or the keyboard, its
    /// offset already says where it will come to rest; to start from there would be a jump.
    func seen(_ view: ListView) -> CGFloat {
      guard now.place.follows, view.layer.animationKeys()?.isEmpty == false, let shown = view.layer.presentation() else { return view.contentOffset.y }
      return shown.bounds.origin.y
    }

    private var top: CGFloat { view.map { -$0.contentInset.top } ?? 0 }
    private var end: CGFloat { view.map { max(top, $0.contentSize.height + $0.contentInset.bottom - $0.bounds.height) } ?? 0 }

    func cover(_ view: ListView, _ insets: UIEdgeInsets) {
      guard view.contentInset != insets else { return }
      #if DEBUG
        FrameLog.note("cover \(view.contentInset) to \(insets) at \(view.contentOffset.y) end \(end) size \(view.contentSize.height) of \(view.bounds)")
      #endif
      let low = insets.bottom - view.contentInset.bottom
      view.contentInset = insets
      view.verticalScrollIndicatorInsets = insets
      // The keyboard lifts what is being read as well, not only the end.
      if now.place.follows { pinned() } else if low != 0 { view.contentOffset.y = min(max(view.contentOffset.y + low, top), end) }
      aim()
    }

    /// While the end is followed, it stays in sight: when an answer grows, the keyboard opens or a row gets its height.
    private func pinned() {
      guard let view, now.place.follows, !view.isTracking, !view.isDecelerating, !gliding, abs(view.contentOffset.y - end) > 0.5 else { return }
      // A line more in the answer that is being written. Inside another movement, or when all is new, it goes with that.
      let way = end - view.contentOffset.y
      if UIView.areAnimationsEnabled, UIView.inheritedAnimationDuration == 0, way > 0, way < 120, !UIAccessibility.isReduceMotionEnabled {
        UIView.animate(withDuration: Self.follow, delay: 0, options: Self.goesOn) { view.contentOffset.y = self.end }
      } else { view.contentOffset.y = end }
    }

    private var gliding = false
    private func toEnd(_ animated: Bool) {
      guard let view else { return }
      now.place.follows = true
      // From far away, start near the end: nobody wants to watch thousands of rows pass.
      let near = end - 2 * view.bounds.height
      if animated, view.contentOffset.y < near { view.contentOffset.y = near }
      gliding = animated && abs(view.contentOffset.y - end) > 1
      view.setContentOffset(CGPoint(x: 0, y: end), animated: animated)
    }

    func scrollViewDidEndScrollingAnimation(_ view: UIScrollView) { gliding = false; pinned() }
    func scrollViewWillBeginDragging(_ view: UIScrollView) { gliding = false }

    func scrollViewDidScroll(_ view: UIScrollView) {
      let below = end - view.contentOffset.y
      if view.isTracking || view.isDecelerating { now.place.follows = below < 40 }
      let away = !now.place.follows && below > 200
      if away != now.place.away { now.place.away = away }
      if now.place.fresh, below < 40 { now.place.fresh = false }
      if !now.place.follows, view.contentOffset.y < 4 * view.bounds.height { now.onNearTop() }
    }
  }
}

/// Whether the end is followed, and the way back to it. Only `away` is on the screen.
@MainActor @Observable final class ListPlace {
  var away = false
  /// Something came below while the user reads above.
  var fresh = false
  @ObservationIgnored var follows = true
  @ObservationIgnored var toEnd: (Bool) -> Void = { _ in }
  /// Where on the screen the words stand that are being sent.
  @ObservationIgnored var launch: CGRect?
  /// The line that was touched, and until when what comes in belongs to it.
  @ObservationIgnored var unfolding: (row: String, until: Date)?
  @ObservationIgnored var field = CGRect.zero
}

/// As wide as the list and as high as its words need. By itself a cell in a layout of one's own asks for both freely, and
/// a paragraph then becomes one cut line.
final class RowCell: UICollectionViewCell {
  override var safeAreaInsets: UIEdgeInsets { .zero }

  override func preferredLayoutAttributesFitting(_ attributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
    let out = attributes.copy() as! UICollectionViewLayoutAttributes
    out.frame.size.height = height(for: attributes.frame.width)
    return out
  }

  func height(for width: CGFloat) -> CGFloat {
    ceil(contentView.systemLayoutSizeFitting(CGSize(width: width, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height)
  }
}

final class ListView: UICollectionView {
  /// The bars and the keyboard are told by `covered`. Handed on, a row that reached under one of them was measured with
  /// it, stood in a gap, and had its text pressed into what was left.
  override var safeAreaInsets: UIEdgeInsets { .zero }

  var onLayout: () -> Void = {}
  override func layoutSubviews() {
    super.layoutSubviews()
    onLayout()
  }
}

/// One row below the other. Heights are kept by row, so that a row that comes back has its height at once, and one that
/// is measured above the top of the screen does not move what is on it.
final class RowsLayout: UICollectionViewLayout {
  var ids: [String] = [] { didSet { invalidateLayout() } }
  private var heights: [String: CGFloat] = [:]
  private var tops: [CGFloat] = [0]
  private var width: CGFloat = 0
  private var textSize: UIContentSizeCategory?
  private var stale = true
  /// A step is one line, everything else is unknown.
  private static func guess(_ id: String) -> CGFloat { id.contains("#step-") ? 26 : 80 }
  private static let bottom: CGFloat = 18

  private final class Context: UICollectionViewLayoutInvalidationContext {}
  override class var invalidationContextClass: AnyClass { Context.self }

  override func prepare() {
    super.prepare()
    guard let view = collectionView else { return }
    let size = view.traitCollection.preferredContentSizeCategory
    if view.bounds.width != width || size != textSize {
      hold()
      width = view.bounds.width
      textSize = size
      heights = [:]
      stale = true
    }
    guard stale else { return }
    stale = false
    tops = [0]
    tops.reserveCapacity(ids.count + 1)
    var y: CGFloat = 0
    for id in ids {
      y += heights[id] ?? Self.guess(id)
      tops.append(y)
    }
  }

  override func invalidateLayout(with context: UICollectionViewLayoutInvalidationContext) {
    stale = true
    super.invalidateLayout(with: context)
  }

  override var collectionViewContentSize: CGSize { CGSize(width: width, height: (tops.last ?? 0) + Self.bottom) }

  // A row that comes into sight while the keyboard or a request moves the page is there, it does not fade in.
  override func initialLayoutAttributesForAppearingItem(at path: IndexPath) -> UICollectionViewLayoutAttributes? { layoutAttributesForItem(at: path) }
  override func finalLayoutAttributesForDisappearingItem(at path: IndexPath) -> UICollectionViewLayoutAttributes? { layoutAttributesForItem(at: path) }

  private func attributes(_ i: Int) -> UICollectionViewLayoutAttributes {
    let a = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: i, section: 0))
    a.frame = CGRect(x: 0, y: tops[i], width: width, height: tops[i + 1] - tops[i])
    return a
  }

  /// The row that covers `y`.
  private func index(at y: CGFloat) -> Int {
    var low = 0, high = tops.count - 1
    while low < high {
      let mid = (low + high + 1) / 2
      if tops[mid] <= y { low = mid } else { high = mid - 1 }
    }
    return low
  }

  override func layoutAttributesForItem(at path: IndexPath) -> UICollectionViewLayoutAttributes? { path.item + 1 < tops.count ? attributes(path.item) : nil }

  override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
    var out: [UICollectionViewLayoutAttributes] = []
    var i = index(at: max(0, rect.minY))
    while i + 1 < tops.count, tops[i] < rect.maxY {
      out.append(attributes(i))
      i += 1
    }
    return out
  }

  override func shouldInvalidateLayout(forBoundsChange bounds: CGRect) -> Bool { bounds.width != width }

  override func shouldInvalidateLayout(forPreferredLayoutAttributes preferred: UICollectionViewLayoutAttributes, withOriginalAttributes original: UICollectionViewLayoutAttributes) -> Bool {
    let i = original.indexPath.item
    guard i < ids.count else { return false }
    return heights[ids[i]] == nil || abs(preferred.frame.height - (heights[ids[i]] ?? 0)) > 0.5
  }

  override func invalidationContext(forPreferredLayoutAttributes preferred: UICollectionViewLayoutAttributes, withOriginalAttributes original: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutInvalidationContext {
    let context = super.invalidationContext(forPreferredLayoutAttributes: preferred, withOriginalAttributes: original)
    let i = original.indexPath.item
    guard i < ids.count, i + 1 < tops.count, let view = collectionView else { return context }
    let known = heights[ids[i]] ?? Self.guess(ids[i])
    heights[ids[i]] = preferred.frame.height
    let grown = preferred.frame.height - known
    let edge = view.contentOffset.y + MessageList.over
    // Not for the row at the top itself when it is being written: its beginning stays where it is.
    // Nor for a card: it grows where it was touched, and that place stays under the finger.
    if tops[i] < edge, tops[i + 1] <= edge + 1 || !ids[i].hasPrefix("card-") && grown > 0 && tops[i + 1] < edge + (view.bounds.height - MessageList.over) / 2 { context.contentOffsetAdjustment = CGPoint(x: 0, y: grown) }
    context.contentSizeAdjustment = CGSize(width: 0, height: grown)
    return context
  }

  /// The row at the top of the screen, and how far into it, before all heights are forgotten.
  var held: (id: String, into: CGFloat)?
  private func hold() {
    guard held == nil, tops.count == ids.count + 1, let view = collectionView else { return }
    held = anchor(at: view.contentOffset.y + MessageList.over)
  }

  func forget() {
    hold()
    heights = [:]
    invalidateLayout()
  }

  func anchor(at y: CGFloat) -> (id: String, into: CGFloat)? {
    let i = index(at: max(0, y))
    guard i < ids.count else { return nil }
    return (ids[i], y - tops[i])
  }

  func y(of id: String) -> CGFloat? {
    if stale { prepare() }
    return ids.firstIndex(of: id).map { tops[$0] }
  }
}
