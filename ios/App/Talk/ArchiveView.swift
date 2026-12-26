import SwiftUI

/// Sessions that were put away. Opened they can be read as before; put back they stand in their folder again.
struct ArchiveView: View {
  @Environment(BridgeStore.self) private var store
  let onOpen: (String) -> Void
  @State private var found: [SessionInfo]?
  @State private var search = ""
  @State private var problem = ""

  var body: some View {
    let names = Dictionary(store.projects.map { ($0.id, $0.name) }) { a, _ in a }
    let shown = (found ?? []).filter { Finder.matches(search, "\(names[$0.projectID] ?? "") \($0.title)") }
      List(shown) { session in
        Button { store.peek(session); onOpen(session.id) } label: {
          VStack(alignment: .leading, spacing: 3) {
            Text(session.title).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(1)
            Text([names[session.projectID], ServerDate.parse(session.updatedAt).map { Say.ago($0) }].compactMap(\.self).joined(separator: ", ")).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1)
          }
          .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityIdentifier("archived")
        .swipeActions(edge: .trailing, allowsFullSwipe: true) { back(session) }
        .contextMenu { back(session) }
        .listRowBackground(Theme.paper).listRowSeparator(.hidden)
      }
      .listStyle(.plain).scrollContentBackground(.hidden).background(Theme.paper)
      .searchable(text: $search, prompt: "보관한 세션 찾기")
      .overlay {
        if found == nil { if problem.isEmpty { ProgressView() } else { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) } }
        else if shown.isEmpty { Text(search.isEmpty ? "보관한 세션이 없습니다." : "찾은 세션이 없습니다.").foregroundStyle(Theme.text2) }
      }
      .alert(problem, isPresented: Binding(get: { found != nil && !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
      .navigationTitle("보관함").navigationBarTitleDisplayMode(.inline)
    .task {
      guard let client = store.client else { return }
      do { found = try await client.archived() } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }

  private func back(_ session: SessionInfo) -> some View {
    Button("되돌리기", systemImage: "arrow.uturn.backward") {
      guard let client = store.client else { return }
      Task {
        do {
          try await client.archive(session.id, false)
          withAnimation { found?.removeAll { $0.id == session.id } }
          await store.load(after: session.id, wasNews: false)
        } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      }
    }
    .tint(Theme.text2)
  }
}
