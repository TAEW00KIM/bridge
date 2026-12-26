import ImageIO
import UIKit
import UniformTypeIdentifiers
#if IN_TESTS
  @testable import BridgePhone
#endif

/// What another app hands over: words and links go into the message, pictures and files along with it. They lie in a
/// folder of the share sheet until it is closed; only small pictures of them are in memory.
struct SharedThing: Identifiable, Sendable {
  let id = UUID()
  let name: String
  let file: URL
  let small: UIImage?
}

enum ShareItems {
  static let most = 6
  static let bytes = 15 * 1024 * 1024
  struct Taken: Sendable { var words: [String] = []; var things: [SharedThing] = []; var left: [String] = [] }

  static func take(_ items: [NSExtensionItem], into folder: URL) async -> Taken {
    var out = Taken()
    for provider in items.flatMap({ $0.attachments ?? [] }) {
      // A link also comes as a file of its own kind in some apps, and a page as text: the link is what is meant.
      if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier), !provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
        if let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL { add(url.absoluteString, to: &out) }
      } else if let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .plainText) ?? false }), provider.suggestedName == nil {
        let found = try? await provider.loadItem(forTypeIdentifier: type)
        if let words = found as? String ?? (found as? Data).map({ String(decoding: $0, as: UTF8.self) }) { add(words, to: &out) }
      } else {
        guard out.things.count < most else { out.left.append("한 번에 \(most)개까지 보낼 수 있습니다."); continue }
        switch await file(provider, folder) {
        case .success(let thing): out.things.append(thing)
        case .failure(let why): out.left.append(why.text)
        }
      }
    }
    return out
  }

  private static func add(_ words: String, to out: inout Taken) {
    let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
    if !words.isEmpty, !out.words.contains(words) { out.words.append(words) }
  }

  private static func file(_ provider: NSItemProvider, _ folder: URL) async -> Result<SharedThing, ShareClient.Failure> {
    let type = provider.registeredTypeIdentifiers.first { UTType($0)?.conforms(to: .image) ?? false } ?? provider.registeredTypeIdentifiers.first { UTType($0)?.conforms(to: .data) ?? false }
    guard let type else { return .failure(.init(text: "보낼 수 없는 것이 있습니다.")) }
    let called = provider.suggestedName
    return await withCheckedContinuation { done in
      // The file is gone when this returns: whatever is kept of it is made in here.
      provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
        guard let url else { return done.resume(returning: .failure(.init(text: "읽지 못한 것이 있습니다."))) }
        done.resume(returning: keep(url, called, UTType(type), folder))
      }
    }
  }

  static func keep(_ url: URL, _ called: String?, _ type: UTType?, _ folder: URL) -> Result<SharedThing, ShareClient.Failure> {
    let ending = url.pathExtension.isEmpty ? type?.preferredFilenameExtension ?? "" : url.pathExtension
    let bare = called.map { ($0 as NSString).pathExtension.lowercased() == ending.lowercased() ? ($0 as NSString).deletingPathExtension : $0 } ?? url.deletingPathExtension().lastPathComponent
    let to = folder.appending(path: UUID().uuidString)
    if type?.conforms(to: .image) ?? false || FileKind.isPicture(url.lastPathComponent) {
      guard let picture = shrunk(url, 2048), let data = picture.jpegData(compressionQuality: 0.8), (try? data.write(to: to, options: .completeFileProtection)) != nil else { return .failure(.init(text: "읽지 못한 사진이 있습니다.")) }
      return .success(SharedThing(name: "\(bare).jpg", file: to, small: shrunk(to, 240)))
    }
    let name = ending.isEmpty ? bare : "\(bare).\(ending)"
    guard FileKind.sends(name) else { return .failure(.init(text: "\(name): 맥이 받지 않는 형식입니다.")) }
    // What is said to be too large is not copied first.
    if let said = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, said > bytes { return .failure(.init(text: tooLarge(name))) }
    guard (try? FileManager.default.copyItem(at: url, to: to)) != nil else { return .failure(.init(text: "\(name): 읽지 못했습니다.")) }
    // Of the copy: what the other app says of its file can be missing.
    let size = (try? FileManager.default.attributesOfItem(atPath: to.path)[.size] as? Int) ?? 0
    guard size > 0, size <= bytes else {
      try? FileManager.default.removeItem(at: to)
      return .failure(.init(text: size == 0 ? "\(name): 비어 있습니다." : tooLarge(name)))
    }
    return .success(SharedThing(name: name, file: to, small: nil))
  }

  private static func tooLarge(_ name: String) -> String { "\(name): 공유 버튼으로는 15MB까지 보낼 수 있습니다. 더 큰 것은 앱에서 붙여 주세요." }

  /// Read from the disk at the size it is needed, and never as a whole.
  private static func shrunk(_ url: URL, _ side: Int) -> UIImage? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
    let how = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCacheImmediately: true] as [CFString: Any]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, how as CFDictionary).map { UIImage(cgImage: $0) }
  }
}
