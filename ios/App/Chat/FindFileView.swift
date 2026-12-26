import SwiftUI

/// A file of the project, or of the session's own copy of it, found by its name.
struct FindFileView: View {
  let session: SessionInfo
  let client: BridgeClient
  @Environment(\.dismiss) private var dismiss
  @State private var search = ""
  @State private var found: [String]?
  @State private var problem = ""
  @State private var open: Open?
  private struct Open: Identifiable { let id: String }

  var body: some View {
    NavigationStack {
      List(found ?? [], id: \.self) { path in
        let shown = FileDiff.unquoted(path[...]), name = (shown as NSString).lastPathComponent, place = (shown as NSString).deletingLastPathComponent
        Button { open = Open(id: shown) } label: {
          VStack(alignment: .leading, spacing: 3) {
            Text(name).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(1).truncationMode(.middle)
            if !place.isEmpty { Text(place).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.head) }
          }
          .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityIdentifier("found").listRowBackground(Theme.paper).listRowSeparator(.hidden)
      }
      .listStyle(.plain).scrollContentBackground(.hidden).background(Theme.paper)
      .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "파일 이름")
      .textInputAutocapitalization(.never).autocorrectionDisabled()
      .overlay {
        if !problem.isEmpty { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) }
        else if found == nil { ProgressView() }
        else if found == [] { Text("찾은 파일이 없습니다.").foregroundStyle(Theme.text2) }
      }
      .navigationTitle("파일").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
      .sheet(item: $open) { FileSheet(path: $0.id, session: session, client: client) }
    }
    // Of the last letters only: the task before is ended with every new one.
    .task(id: search) {
      if found != nil { try? await Task.sleep(for: .milliseconds(250)) }
      guard !Task.isCancelled else { return }
      do {
        let now = try await client.files(of: session, named: search.trimmingCharacters(in: .whitespaces))
        guard !Task.isCancelled else { return }
        found = now
        problem = ""
      } catch { if !Task.isCancelled { found = nil; problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text } }
    }
  }
}
