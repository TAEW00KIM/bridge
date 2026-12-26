import PhotosUI
import SwiftUI

struct Photo: Identifiable, Equatable {
  let id = UUID()
  let data: Data
  /// Of a file. A picture has none.
  var name: String?
}

/// One low line at rest. It opens where it is touched, into the words above and the controls below.
struct Composer: View {
  @Binding var draft: String
  @Binding var photos: [Photo]
  let running: Bool
  /// The keyboard is up.
  var typing = false
  let hint: String
  let info: SessionInfo?
  /// Where the words stand on the screen.
  var onPlace: (CGRect) -> Void = { _ in }
  let onSend: () -> Void
  let onStop: () -> Void
  /// Nil where the agent cannot be asked beside its work.
  var onAside: (() -> Void)?
  @State private var focused = false
  @State private var picking = false
  @State private var finding = false
  @State private var skills = false
  @State private var picked: [PhotosPickerItem] = []
  @State private var note = ""
  @Environment(\.accessibilityReduceMotion) private var still
  @ScaledMetric(relativeTo: .body) private var mark = 18.0
  static let maxPhotos = 6

  private var empty: Bool { draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && photos.isEmpty }
  private var motion: Animation { Motion.composer.animation(still: still) }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !note.isEmpty { Text(note).font(Letters.meta).foregroundStyle(Theme.danger).padding(.horizontal, 14) }
      field(open: focused || !empty)
    }
    .animation(motion, value: focused)
    .animation(motion, value: typing)
    .animation(motion, value: empty)
    .animation(Motion.swap.animation(still: still), value: running)
    .animation(motion, value: photos)
    .photosPicker(isPresented: $picking, selection: $picked, maxSelectionCount: Self.maxPhotos, matching: .images)
    .fileImporter(isPresented: $finding, allowedContentTypes: [.item], allowsMultipleSelection: true) { if case .success(let found) = $0 { add(files: found) } }
    .sheet(isPresented: $skills) { if let info { SkillsView(session: info) { draft = Skill.put($0, before: draft) } } }
    .onChange(of: picked) { _, items in
      guard !items.isEmpty else { return }
      picked = []
      Task {
        var found: [Data] = []
        for item in items { if let data = try? await item.loadTransferable(type: Data.self) { found.append(data) } }
        add(found)
      }
    }
    #if DEBUG
      .task {
        let n = UserDefaults.standard.integer(forKey: "tryPhotos")
        if n > 0, photos.isEmpty { add((0..<n).map(Self.sample)) }
      }
    #endif
  }

  private func field(open: Bool) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      if !photos.isEmpty { strip(Radius.inside(Radius.composer, by: 10)).padding(.top, 10) }
      GrowLayout(open: open ? 1 : 0) {
        Menu {
          Button("사진", systemImage: "photo") { picking = true }
          Button("파일", systemImage: "doc") { finding = true }
          // Codex has them in its own way.
          if let info, info.provider != "codex" { Button("스킬", systemImage: "wand.and.sparkles") { skills = true } }
        } label: {
          Image(systemName: "plus").font(.system(size: min(mark, 26), weight: .medium)).foregroundStyle(Theme.ink).frame(width: 36, height: 36).contentShape(.rect.inset(by: -4))
        }
        .buttonStyle(.plain).accessibilityLabel("사진, 파일, 스킬").accessibilityIdentifier("photos")
        words
        // A stack is one place also while the session has not been read; a group without anything in it is none.
        ZStack { if let info { ModelMenu(info: info) } }.opacity(open ? 1 : 0)
          // After the words have made room, and gone before they come back.
          .animation(still ? Motion.still.animation : open ? Motion.swap.animation.delay(0.1) : .easeOut(duration: 0.06), value: open)
          .allowsHitTesting(open).accessibilityHidden(!open)
        ends
      }
    }
    .clipShape(.rect(cornerRadius: Radius.composer))
    .background { Raised(radius: Radius.composer) }
    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { KeyboardAway.barTop = $0 }
  }

  private var words: some View {
    MessageField(text: $draft, focused: $focused, hint: hint, onPictures: add)
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { onPlace($0) }
  }

  /// Nothing while there is nothing to send. Sending and stopping are the same place, one turns into the other.
  private var ends: some View {
    let side = 2 * Radius.inside(Radius.composer, by: 6)
    return HStack(spacing: 14) {
      // In the line that is there anyway: nothing becomes higher or lower for it.
      if typing, focused { KeyboardDown(size: min(mark, 26)).transition(.opacity) }
      if running, !empty {
        Button(action: onStop) {
          Image(systemName: "stop.fill").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.ink)
            .frame(width: side, height: side).background(Theme.soft, in: .circle).contentShape(.circle.inset(by: -4))
        }
        .buttonStyle(.plain).accessibilityLabel("멈추기").transition(.opacity)
      }
      if running || !empty {
        let stops = empty
        Button(action: stops ? onStop : onSend) {
          Swap(stops: stops, arrow: 17, square: 13)
            .foregroundStyle(Theme.paper).frame(width: side, height: side).background(Theme.ink, in: .circle).contentShape(.circle.inset(by: -4))
        }
        .buttonStyle(Pressed()).accessibilityLabel(stops ? "멈추기" : "보내기").accessibilityIdentifier("send")
        .contextMenu {
          if running, !stops, photos.isEmpty, let onAside { Button("멈추지 않고 옆에서 묻기", systemImage: "bubble.left.and.text.bubble.right", action: onAside) }
        }
        .transition(.scale(scale: 0.6).combined(with: .opacity))
      }
    }
  }

  private func strip(_ radius: CGFloat) -> some View {
    ScrollView(.horizontal) {
      HStack(spacing: 8) { ForEach(photos) { photo in Thumb(photo: photo, radius: radius) { photos.removeAll { $0.id == photo.id } }.transition(.scale(scale: 0.5, anchor: .bottomLeading).combined(with: .opacity)) } }
        .padding(.horizontal, 10)
    }
    .scrollIndicators(.hidden).scrollClipDisabled()
  }

  /// What the Mac takes at most (its setting can be lower or higher, then it says so itself).
  nonisolated static let most = 25 * 1024 * 1024

  private func add(files: [URL]) {
    Task {
      var said = files.count > Self.maxPhotos - photos.count ? "한 번에 \(Self.maxPhotos)개까지 붙일 수 있습니다." : ""
      for url in files.prefix(max(Self.maxPhotos - photos.count, 0)) {
        switch await Task.detached(operation: { Self.read(url) }).value {
        case .success(let photo): photos.append(photo)
        case .failure(let why): said = why.text
        }
      }
      note = said
    }
  }

  struct Unfit: Error { let text: String }
  nonisolated static func read(_ url: URL) -> Result<Photo, Unfit> {
    let name = url.lastPathComponent
    // A file of another app is only open to this one while it is asked for.
    let asked = url.startAccessingSecurityScopedResource()
    defer { if asked { url.stopAccessingSecurityScopedResource() } }
    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
    guard size <= most else { return .failure(Unfit(text: "\(name): 25MB보다 커서 붙이지 못했습니다.")) }
    guard FileKind.sends(name) else { return .failure(Unfit(text: "\(name): 맥이 받지 않는 형식입니다.")) }
    guard let data = try? Data(contentsOf: url) else { return .failure(Unfit(text: "\(name): 읽지 못했습니다.")) }
    guard !data.isEmpty else { return .failure(Unfit(text: "\(name): 비어 있어 붙이지 못했습니다.")) }
    if FileKind.isPicture(name), let picture = PictureStore.forSending(data) { return .success(Photo(data: picture)) }
    return .success(Photo(data: data, name: name))
  }

  private func add(_ datas: [Data]) {
    Task {
      var unread = false
      for data in datas.prefix(Self.maxPhotos) {
        guard photos.count < Self.maxPhotos else { break }
        if let ready = await Task.detached(operation: { PictureStore.forSending(data) }).value { photos.append(Photo(data: ready)) } else { unread = true }
      }
      note = unread ? "읽지 못한 사진이 있습니다." : ""
    }
  }

  #if DEBUG
    static func sample(_ n: Int) -> Data {
      UIGraphicsImageRenderer(size: CGSize(width: 600, height: 800)).image { c in
        (n % 2 == 0 ? UIColor(red: 0.42, green: 0.55, blue: 0.5, alpha: 1) : UIColor(red: 0.74, green: 0.62, blue: 0.46, alpha: 1)).setFill()
        c.fill(CGRect(x: 0, y: 0, width: 600, height: 800))
        UIColor.white.withAlphaComponent(0.5).setFill()
        for (i, w) in [420, 300, 360].enumerated() { UIBezierPath(roundedRect: CGRect(x: 80, y: 300 + i * 90, width: w, height: 34), cornerRadius: 17).fill(with: .normal, alpha: 0.6) }
      }.jpegData(compressionQuality: 0.9)!
    }
  #endif
}

/// Stands out from the page by light and not by a line: a soft shadow by day, a lighter ground by night.
struct Raised: View {
  let radius: CGFloat
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    RoundedRectangle(cornerRadius: radius).fill(Theme.field)
      .shadow(color: .black.opacity(scheme == .dark ? 0.35 : 0.09), radius: 14, y: 4)
      .shadow(color: .black.opacity(scheme == .dark ? 0 : 0.05), radius: 1, y: 0.5)
      .overlay { RoundedRectangle(cornerRadius: radius).strokeBorder(.white.opacity(scheme == .dark ? 0.09 : 0), lineWidth: 0.5) }
  }
}

/// The arrow and the square, one in place of the other. The system's own exchange of symbols waits for the first to go.
private struct Swap: View {
  let stops: Bool
  let arrow: CGFloat, square: CGFloat
  @Environment(\.accessibilityReduceMotion) private var still

  var body: some View {
    ZStack {
      Image(systemName: "arrow.up").font(.system(size: arrow, weight: .semibold)).opacity(stops ? 0 : 1).scaleEffect(stops && !still ? 0.6 : 1)
      Image(systemName: "stop.fill").font(.system(size: square, weight: .semibold)).opacity(stops ? 1 : 0).scaleEffect(stops || still ? 1 : 0.6)
    }
    .animation(Motion.swap.animation(still: still), value: stops)
  }
}

/// Puts the keyboard away. What was written stays.
struct KeyboardDown: View {
  var size: CGFloat = 18

  var body: some View {
    Button { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) } label: {
      Image(systemName: "keyboard.chevron.compact.down").font(.system(size: size)).foregroundStyle(Theme.text2).frame(width: 36, height: 36).contentShape(.rect.inset(by: -4))
    }
    .buttonStyle(.plain).accessibilityLabel("키보드 내리기").accessibilityIdentifier("keyboardDown")
  }
}

/// Goes in a little under the finger, at once.
private struct Pressed: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.scaleEffect(configuration.isPressed ? 0.92 : 1).animation(.easeOut(duration: 0.1), value: configuration.isPressed)
  }
}

/// A picture that will be sent. Pushed up it goes away.
private struct Thumb: View {
  let photo: Photo
  let radius: CGFloat
  let onRemove: () -> Void
  @State private var up: CGFloat = 0

  var body: some View {
    Group {
      if let name = photo.name {
        VStack(alignment: .leading, spacing: 4) {
          Image(systemName: "doc").font(.system(size: 16)).foregroundStyle(Theme.text2)
          Spacer(minLength: 0)
          Text(name).font(.caption2).foregroundStyle(Theme.ink).lineLimit(2).truncationMode(.middle)
        }
        .padding(8).frame(width: 72, height: 72, alignment: .leading).background(Theme.soft)
      } else if let image = UIImage(data: photo.data) { Image(uiImage: image).resizable().scaledToFill() }
    }
      .frame(width: 72, height: 72).clipShape(.rect(cornerRadius: radius))
      .overlay(alignment: .topTrailing) {
        Button(action: onRemove) {
          Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
            .frame(width: 22, height: 22).background(.black.opacity(0.55), in: .circle).padding(5)
            .frame(width: 44, height: 44, alignment: .topTrailing).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityLabel(photo.name.map { "\($0) 빼기" } ?? "사진 빼기")
      }
      .offset(y: up).opacity(1 + up / 90)
      .simultaneousGesture(
        DragGesture(minimumDistance: 10)
          .onChanged { v in if v.translation.height < 0, abs(v.translation.height) > abs(v.translation.width) { up = v.translation.height } }
          .onEnded { v in if up < -36 || up < 0 && v.predictedEndTranslation.height < -90 { onRemove() } else { withAnimation(.smooth(duration: 0.2)) { up = 0 } } }
      )
  }
}

/// Plus, words, model and sending: in one line (0) or the words above the rest (1). In between everything is on its way
/// from the one place to the other. The words are always empty then, so none are set anew.
private struct GrowLayout: Layout {
  var open: CGFloat
  var animatableData: CGFloat { get { open } set { open = newValue } }
  private let edge: CGFloat = 6, side = 2 * Radius.inside(Radius.composer, by: 6), text: CGFloat = 18

  private func mix(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * open }

  private struct Plan { var height: CGFloat; var field: CGRect; var row: CGFloat; var ends: CGSize }
  private func plan(_ width: CGFloat, _ s: Subviews) -> Plan {
    let ends = s[3].sizeThatFits(.unspecified)
    let fieldX = mix(edge + side + 8, text)
    let fieldW = mix(width - (edge + side + 8) - (ends.width > 0 ? ends.width + edge + 8 : text), width - 2 * text)
    let fieldH = s[1].sizeThatFits(ProposedViewSize(width: fieldW, height: nil)).height
    let low = max(fieldH + 4, edge * 2 + side)
    let high = 3 + fieldH + side + edge
    let height = mix(low, high)
    return Plan(height: height, field: CGRect(x: fieldX, y: mix((low - fieldH) / 2, 3), width: fieldW, height: fieldH), row: mix(height / 2, height - edge - side / 2), ends: ends)
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.replacingUnspecifiedDimensions(by: CGSize(width: 340, height: 48)).width
    return CGSize(width: width, height: plan(width, subviews).height)
  }

  func placeSubviews(in b: CGRect, proposal: ProposedViewSize, subviews s: Subviews, cache: inout ()) {
    let p = plan(b.width, s)
    s[0].place(at: CGPoint(x: b.minX + edge, y: b.minY + p.row), anchor: .leading, proposal: .unspecified)
    s[1].place(at: CGPoint(x: b.minX + p.field.minX, y: b.minY + p.field.minY), anchor: .topLeading, proposal: ProposedViewSize(p.field.size))
    s[2].place(at: CGPoint(x: b.minX + edge + side + 10, y: b.minY + p.row), anchor: .leading, proposal: ProposedViewSize(width: b.width - 2 * edge - side - 10 - p.ends.width - 8, height: side))
    s[3].place(at: CGPoint(x: b.maxX - edge, y: b.minY + p.row), anchor: .trailing, proposal: .unspecified)
  }
}

/// Which model answers and how hard it thinks. Shown where the message is written, because it belongs to the next one.
struct ModelMenu: View {
  let info: SessionInfo
  @Environment(BridgeStore.self) private var store

  private var name: String {
    let known = store.models[info.provider ?? ""]?.first { $0.id == info.model }?.label
    return known ?? (info.model ?? "").capitalized
  }

  var body: some View {
    Menu { ModelChoices(info: info) } label: {
      HStack(spacing: 5) {
        Text(name).fontWeight(.medium).foregroundStyle(Theme.ink)
        if let effort = Effort(rawValue: info.effort ?? "") { Text(effort.name).foregroundStyle(Theme.text2) }
        Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text3)
      }
      .font(Letters.label).lineLimit(1).frame(minHeight: 36).contentShape(.rect.inset(by: -4))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("모델 \(name), 생각 \(Effort(rawValue: info.effort ?? "")?.name ?? "")")
  }
}

struct ModelChoices: View {
  let info: SessionInfo
  @Environment(BridgeStore.self) private var store

  var body: some View {
    Picker("생각의 깊이", selection: Binding(get: { info.effort ?? "" }, set: { change(["primary_effort": $0]) })) {
      ForEach(Effort.allCases) { Text($0.name).tag($0.rawValue) }
    }
    .pickerStyle(.menu)
    if let models = store.models[info.provider ?? ""], !models.isEmpty {
      Picker("모델", selection: Binding(get: { info.model ?? "" }, set: { change(["primary_model": $0]) })) {
        ForEach(models) { Text($0.label).tag($0.id) }
      }
      .pickerStyle(.menu)
    }
  }

  private func change(_ what: [String: String]) {
    guard let client = store.client else { return }
    Task { try? await client.change(info.id, what); await store.load() }
  }
}

/// UITextView: SwiftUI's field takes no pictures from the clipboard. Grows to six lines, on a phone on its side to two.
struct MessageField: UIViewRepresentable {
  @Binding var text: String
  @Binding var focused: Bool
  let hint: String
  let onPictures: ([Data]) -> Void

  final class Field: UITextView {
    /// Drawn like what is written, by the same letters in the same line: it stands where the first word will stand.
    let hint = UILabel()
    /// One line always stands in the middle, where the buttons beside it stand. A line of small letters is lower than a
    /// finger needs: the rest is shared out above and below. What the view itself adds below every line counts as below.
    func fit() {
      guard let font else { return }
      let above = max(11, (Space.touch - font.lineHeight) / 2), now = UIEdgeInsets(top: above, left: 0, bottom: above - font.leading, right: 0)
      if textContainerInset != now { textContainerInset = now }
    }
    override func layoutSubviews() {
      fit()
      super.layoutSubviews()
      let place = CGRect(x: textContainerInset.left, y: textContainerInset.top, width: bounds.width - textContainerInset.left - textContainerInset.right, height: hint.font.lineHeight)
      if hint.frame != place { hint.frame = place }
    }
    var onPictures: (([Data]) -> Void)?
    // hasImages does not read the clipboard, so that the system does not announce it before the user pastes.
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
      if action == #selector(UIResponderStandardEditActions.paste(_:)), UIPasteboard.general.hasImages { return true }
      return super.canPerformAction(action, withSender: sender)
    }
    override func paste(_ sender: Any?) {
      guard UIPasteboard.general.hasImages else { return super.paste(sender) }
      let found = UIPasteboard.general.items.compactMap { item in ["public.png", "public.jpeg", "public.heic"].lazy.compactMap { item[$0] as? Data }.first }
      let pictures = found.isEmpty ? (UIPasteboard.general.images ?? []).compactMap { $0.pngData() } : found
      if pictures.isEmpty { super.paste(sender) } else { onPictures?(pictures) }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> Field {
    let field = Field()
    field.delegate = context.coordinator
    field.backgroundColor = .clear
    field.font = .preferredFont(forTextStyle: .body)
    field.adjustsFontForContentSizeCategory = true
    field.textColor = Theme.inkUI
    field.tintColor = UIColor(Theme.accent)
    field.textContainer.lineFragmentPadding = 0
    field.showsVerticalScrollIndicator = false
    // Until it is full: a field that scrolls jumps by a line whenever one is added.
    field.isScrollEnabled = false
    field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    field.accessibilityLabel = "메시지"
    field.hint.textColor = UIColor(Theme.text3)
    field.hint.font = field.font
    field.hint.adjustsFontForContentSizeCategory = true
    field.hint.isAccessibilityElement = false
    field.addSubview(field.hint)
    field.accessibilityIdentifier = "message"
    #if DEBUG
      if UserDefaults.standard.bool(forKey: "tryFocus") { DispatchQueue.main.asyncAfter(deadline: .now() + (UserDefaults.standard.string(forKey: "tryPlay") == nil ? 1.5 : 2.4)) { field.becomeFirstResponder() } }
    #endif
    return field
  }

  func updateUIView(_ field: Field, context: Context) {
    context.coordinator.parent = self
    field.fit()
    field.onPictures = onPictures
    if field.hint.text != hint { field.hint.text = hint }
    defer { field.hint.isHidden = !field.text.isEmpty }
    guard field.text != text else { return }
    if field.markedTextRange == nil { field.text = text } else if text.isEmpty {
      // Sent while a Korean syllable was still being put together.
      field.unmarkText()
      field.text = ""
    }
  }

  func sizeThatFits(_ proposal: ProposedViewSize, uiView field: Field, context: Context) -> CGSize? {
    let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? 240
    field.fit()
    let line = field.font?.lineHeight ?? 22, gap = field.font?.leading ?? 0
    let height = field.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    // On its side the phone has room for little more than the keyboard.
    let most = (line + gap) * (context.environment.verticalSizeClass == .compact ? 2 : 6) + field.textContainerInset.top + field.textContainerInset.bottom
    if field.isScrollEnabled != (height > most + 1) { field.isScrollEnabled = height > most + 1 }
    return CGSize(width: width, height: min(max(height, Space.touch), most))
  }

  @MainActor final class Coordinator: NSObject, UITextViewDelegate {
    var parent: MessageField
    init(_ parent: MessageField) { self.parent = parent }
    func textViewDidBeginEditing(_ field: UITextView) { parent.focused = true; KeyboardAway.bar = field }
    func textViewDidEndEditing(_ field: UITextView) { parent.focused = false }
    func textViewDidChange(_ field: UITextView) {
      // Gone with the first letter, not after it.
      (field as? Field)?.hint.isHidden = !field.text.isEmpty
      if parent.text != field.text { parent.text = field.text }
    }
  }
}
