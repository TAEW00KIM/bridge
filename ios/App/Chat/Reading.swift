import SwiftUI
import UIKit

/// Code or text on a screen of its own.
struct CodeOf: Identifiable {
  let id = UUID()
  let title: String
  let text: String
  var mono = true
}

private struct ShowCodeKey: EnvironmentKey { static var defaultValue: ((CodeOf) -> Void)? { nil } }
extension EnvironmentValues { var showCode: ((CodeOf) -> Void)? { get { self[ShowCodeKey.self] } set { self[ShowCodeKey.self] = newValue } } }

/// Text whose parts can be chosen: SwiftUI's own selection copies only all of it.
struct ChooseText: UIViewRepresentable {
  let text: String
  let mono: Bool

  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.isEditable = false
    view.backgroundColor = .clear
    view.adjustsFontForContentSizeCategory = true
    view.textContainerInset = UIEdgeInsets(top: 12, left: 11, bottom: 24, right: 11)
    view.accessibilityIdentifier = "reading"
    return view
  }

  func updateUIView(_ view: UITextView, context: Context) {
    guard view.text != text else { return }
    view.font = mono ? UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular)) : .preferredFont(forTextStyle: .body)
    view.textColor = Theme.inkUI
    view.text = text
  }
}

/// Lines are broken here instead of going on to the right.
struct ReadingSheet: View {
  let title: String
  let text: String
  var mono = true
  @Environment(\.dismiss) private var dismiss
  @State private var copied = 0

  var body: some View {
    NavigationStack {
      ChooseText(text: text, mono: mono)
        .ignoresSafeArea(edges: .bottom)
        .background(Theme.paper)
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } }
          ToolbarItem(placement: .topBarTrailing) { Button(copied > 0 ? "복사함" : "전체 복사") { UIPasteboard.general.string = text; copied += 1 } }
        }
    }
    .sensoryFeedback(.success, trigger: copied)
  }
}

/// A file of the Mac that an answer names.
struct FileSheet: View {
  let path: String
  let session: SessionInfo
  let client: BridgeClient
  @Environment(\.dismiss) private var dismiss
  @State private var file: MacFile?
  @State private var problem = ""

  private var name: String { (path as NSString).lastPathComponent }

  var body: some View {
    Group {
      if let file, file.kind == "image" { PictureViewer(path: file.absPath ?? path, label: name, preview: nil).environment(\.bridgeClient, client) }
      else if let file, file.kind == "code" || file.kind == "text" { ReadingSheet(title: name, text: shown(file)) }
      else { page }
    }
    .task {
      do { file = try await client.file(path, of: session) } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }

  private func shown(_ file: MacFile) -> String { file.content + (file.truncated == true ? "\n\n(파일이 길어 앞부분만 보입니다)" : "") }

  private var page: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 14) {
          if let file, file.kind == "markdown" {
            ForEach(Array(Markdown.blocks(shown(file)).enumerated()), id: \.offset) { _, b in MDBlockView(block: b).lineSpacing(5) }
          } else if file != nil {
            Text("이 파일은 맥에서 열어 주세요.").foregroundStyle(Theme.text2)
          }
          if !problem.isEmpty { Text(problem).foregroundStyle(Theme.text2) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(Theme.side)
      }
      .overlay { if file == nil, problem.isEmpty { ProgressView() } }
      .background(Theme.paper).foregroundStyle(Theme.ink)
      .environment(\.bridgeClient, client)
      .environment(\.openURL, OpenURLAction { $0.scheme == FileLink.scheme ? .discarded : .systemAction })
      .navigationTitle(name).navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
  }
}
