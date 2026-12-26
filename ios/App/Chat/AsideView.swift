import SwiftUI

struct Aside: Identifiable, Equatable {
  let id = UUID()
  let question: String
}

/// A question beside the work that goes on. It stays out of the conversation, and nothing is run for it.
struct AsideView: View {
  let aside: Aside
  let session: SessionInfo
  let client: BridgeClient
  /// The question goes back to the field, to be asked in the conversation or once more.
  let onBack: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var answer: [MDBlock]?
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 14) {
          Text(aside.question).font(Letters.label).foregroundStyle(Theme.text2).textSelection(.enabled)
          if let answer { ForEach(Array(answer.enumerated()), id: \.offset) { _, b in MDBlockView(block: b) } } else if problem.isEmpty {
            HStack(spacing: 8) { StateMark(.works); Text("답을 기다립니다. 하던 일은 계속됩니다.") }.font(Letters.label).foregroundStyle(Theme.text2)
          } else {
            Text(problem).foregroundStyle(Theme.danger)
            Button("입력창으로 되돌리기") { dismiss(); onBack() }.font(Letters.link).foregroundStyle(Theme.ink).frame(minHeight: 44)
          }
        }
        .padding(Theme.side).frame(maxWidth: .infinity, alignment: .leading)
      }
      .background(Theme.paper).foregroundStyle(Theme.ink)
      .navigationTitle("곁가지 질문").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
    .modifier(OpensWhatIsNamed(session: session, client: client))
    .presentationDetents([.medium, .large])
    .task {
      do { answer = Markdown.blocks(try await client.aside(aside.question, in: session.id)) } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }
}

/// Files, code and pictures in a text that stands outside of the conversation open as they do in it.
struct OpensWhatIsNamed: ViewModifier {
  let session: SessionInfo
  let client: BridgeClient
  @State private var file: Named?
  @State private var code: CodeOf?
  @State private var picture: PictureOf?
  private struct Named: Identifiable { let id: String }

  func body(content: Content) -> some View {
    content
      .environment(\.bridgeClient, client)
      .environment(\.showCode) { code = $0 }
      .environment(\.showPicture) { picture = $0 }
      .environment(\.openURL, OpenURLAction { url in
        guard let path = FileLink.path(url) else { return .systemAction }
        file = Named(id: path)
        return .handled
      })
      .sheet(item: $file) { FileSheet(path: $0.id, session: session, client: client) }
      .sheet(item: $code) { ReadingSheet(title: $0.title, text: $0.text, mono: $0.mono) }
      .fullScreenCover(item: $picture) { PictureViewer(path: $0.path, label: $0.label, preview: $0.preview).environment(\.bridgeClient, client) }
  }
}
