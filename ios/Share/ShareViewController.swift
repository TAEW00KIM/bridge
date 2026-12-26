import SwiftUI
import UIKit

/// Named in the Info.plist. Holds the page and the folder of what was handed over, and clears that when it goes.
@objc(ShareViewController) final class ShareViewController: UIViewController {
  private let folder = FileManager.default.temporaryDirectory.appending(path: "share-\(UUID().uuidString)")

  private var reading: Task<Void, Never>?

  override func viewDidLoad() {
    super.viewDidLoad()
    // What a sheet that was ended by the system had left behind.
    let old = (try? FileManager.default.contentsOfDirectory(at: FileManager.default.temporaryDirectory, includingPropertiesForKeys: nil)) ?? []
    for one in old where one.lastPathComponent.hasPrefix("share-") || one.pathExtension == "json" { try? FileManager.default.removeItem(at: one) }
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let model = ShareModel()
    let page = UIHostingController(rootView: ShareView(model: model) { [weak self] in self?.close() })
    addChild(page)
    page.view.frame = view.bounds
    page.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(page.view)
    page.didMove(toParent: self)
    KeyboardAway.attach(to: view)
    // Not by a pull on the sheet: while it sends, that would end it half way.
    isModalInPresentation = true
    let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
    reading = Task { [folder] in await model.start(items, folder) }
  }

  private func close() {
    reading?.cancel()
    try? FileManager.default.removeItem(at: folder)
    extensionContext?.completeRequest(returningItems: nil)
  }
}
