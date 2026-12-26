import ImageIO
import SwiftUI

/// Pictures that lie on the Mac. Fetched in the size they are shown in and decoded off the main thread.
actor PictureStore {
  /// Safe from any thread by itself.
  nonisolated(unsafe) private let cache = NSCache<NSString, UIImage>()
  private var loading: [String: Task<UIImage?, Never>] = [:]

  init() { cache.totalCostLimit = 80 * 1024 * 1024 }

  nonisolated let sizes = Locked<[String: CGSize]>([:])

  private nonisolated static func key(_ path: String, _ width: Int, _ client: BridgeClient) -> String { "\(client.address.host)|\(width)|\(path)" }
  nonisolated func known(_ path: String, width: Int, client: BridgeClient?) -> UIImage? { client.flatMap { cache.object(forKey: Self.key(path, width, $0) as NSString) } }

  func picture(_ path: String, width: Int, client: BridgeClient) async -> UIImage? {
    let key = Self.key(path, width, client)
    if let hit = cache.object(forKey: key as NSString) { return hit }
    if let running = loading[key] { return await running.value }
    let task = Task.detached(priority: .userInitiated) { () -> UIImage? in
      guard let data = try? await client.picture(path, width: width) else { return nil }
      return Self.decode(data, side: width * 3)
    }
    loading[key] = task
    let image = await task.value
    loading[key] = nil
    if let image {
      cache.setObject(image, forKey: key as NSString, cost: Int(image.size.width * image.size.height * image.scale * image.scale) * 4)
      sizes.with { $0[path] = image.size }
    }
    return image
  }

  static func decode(_ data: Data, side: Int) -> UIImage? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: side,
    ]
    guard let source = CGImageSourceCreateWithData(data as CFData, nil), let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    return UIImage(cgImage: image)
  }

  /// A photo of the library as the Mac wants it: JPEG, at most 2048 pixels.
  static func forSending(_ data: Data) -> Data? { decode(data, side: 2048)?.jpegData(compressionQuality: 0.8) }

  static let shared = PictureStore()
}

struct PictureView: View {
  let path: String
  let label: String
  @Environment(\.bridgeClient) private var client
  @State private var loaded: UIImage?
  @State private var failed = false
  /// Set by the list: a row can be reused while its picture is open.
  @Environment(\.showPicture) private var show
  @State private var open = false

  private var image: UIImage? { loaded ?? PictureStore.shared.known(path, width: 600, client: client) }

  /// The place a picture will take is held at the height of a phone's screenshot until its size is known.
  static let height: CGFloat = 300

  var body: some View {
    Button { if let show { show(PictureOf(path: path, label: label, preview: image)) } else { open = true } } label: {
      Group {
        if let image { Image(uiImage: image).resizable().scaledToFit() } else {
          Rectangle().fill(Theme.soft).aspectRatio(known, contentMode: .fit)
            .overlay { if failed { Text("그림을 받지 못했습니다").font(Letters.meta).foregroundStyle(Theme.text3).padding(8) } }
        }
      }
      .frame(maxHeight: Self.height, alignment: .leading)
      .clipShape(.rect(cornerRadius: Radius.code))
    }
    .buttonStyle(.plain)
    .disabled(image == nil)
    .frame(maxWidth: .infinity, minHeight: known.width / known.height < 1 ? Self.height : nil, alignment: .leading)
    .accessibilityLabel(label.isEmpty ? "그림" : label)
    .task(id: path) {
      guard image == nil, let client else { return }
      loaded = await PictureStore.shared.picture(path, width: 600, client: client)
      failed = loaded == nil && !Task.isCancelled
    }
    .fullScreenCover(isPresented: $open) { PictureViewer(path: path, label: label, preview: image) }
  }

  private var known: CGSize { PictureStore.shared.sizes.value[path] ?? CGSize(width: 1206, height: 2622) }
}

struct PictureViewer: View {
  let path: String
  let label: String
  let preview: UIImage?
  @Environment(\.bridgeClient) private var client
  @Environment(\.dismiss) private var dismiss
  @State private var image: UIImage?

  var body: some View {
    NavigationStack {
      ZoomView(image: image ?? preview)
        .ignoresSafeArea(edges: .bottom)
        .background(.black)
        .navigationTitle(label).navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } }
          if let shown = image ?? preview { ToolbarItem(placement: .topBarTrailing) { ShareLink(item: Image(uiImage: shown), preview: SharePreview(label.isEmpty ? "그림" : label)) } }
        }
    }
    .preferredColorScheme(.dark)
    .task { if let client { image = await PictureStore.shared.picture(path, width: 1200, client: client) } }
  }
}

/// UIScrollView zooms as Photos does; SwiftUI has nothing of the kind.
private struct ZoomView: UIViewRepresentable {
  let image: UIImage?

  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeUIView(context: Context) -> UIScrollView {
    let scroll = UIScrollView()
    scroll.maximumZoomScale = 5
    scroll.delegate = context.coordinator
    let view = context.coordinator.view
    view.contentMode = .scaleAspectFit
    view.frame = scroll.bounds
    view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    scroll.addSubview(view)
    let twice = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.toggle))
    twice.numberOfTapsRequired = 2
    scroll.addGestureRecognizer(twice)
    return scroll
  }
  func updateUIView(_ scroll: UIScrollView, context: Context) { context.coordinator.view.image = image }

  @MainActor final class Coordinator: NSObject, UIScrollViewDelegate {
    let view = UIImageView()
    func viewForZooming(in scrollView: UIScrollView) -> UIView? { view }
    @objc func toggle(_ tap: UITapGestureRecognizer) {
      guard let scroll = tap.view as? UIScrollView else { return }
      scroll.setZoomScale(scroll.zoomScale > 1 ? 1 : 2.5, animated: true)
    }
  }
}

private struct ShowKey: EnvironmentKey { static var defaultValue: ((PictureOf) -> Void)? { nil } }
private struct ClientKey: EnvironmentKey { static let defaultValue: BridgeClient? = nil }
extension EnvironmentValues {
  var showPicture: ((PictureOf) -> Void)? { get { self[ShowKey.self] } set { self[ShowKey.self] = newValue } }
  var bridgeClient: BridgeClient? { get { self[ClientKey.self] } set { self[ClientKey.self] = newValue } }
}
