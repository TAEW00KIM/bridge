import SwiftUI

/// The order of the folders, or of the sessions of one folder. The Mac shows them in the same.
struct OrderView: View {
  enum What: Identifiable { case folders, sessions(Folder); var id: String { if case .sessions(let f) = self { f.id } else { "" } } }
  struct Part: Identifiable { let id: String; let name: String?; var rows: [Row] }
  struct Row: Identifiable, Equatable { let id: String; let name: String }

  let what: What
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var parts: [Part] = []
  @State private var moved = false
  @State private var busy = false
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      List {
        ForEach($parts) { $part in
          Section {
            ForEach(part.rows) { Text($0.name).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(1) }
              .onMove { part.rows.move(fromOffsets: $0, toOffset: $1); moved = true }
              .listRowBackground(Theme.paper).listRowSeparator(.hidden)
          } header: { if let name = part.name { Text(name).font(Letters.meta).foregroundStyle(Theme.text3) } }
        }
        if case .sessions = what { Text("다른 세션이 시작한 하위 세션은 그 세션을 따라 움직입니다.").font(Letters.meta).foregroundStyle(Theme.text3).listRowBackground(Theme.paper).listRowSeparator(.hidden) }
      }
      .listStyle(.plain).scrollContentBackground(.hidden).background(Theme.paper)
      .environment(\.editMode, .constant(.active))
      .alert(problem, isPresented: Binding(get: { !problem.isEmpty }, set: { if !$0 { problem = "" } })) { Button("확인") {} }
      .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) { Button("취소") { dismiss() } }
        ToolbarItem(placement: .topBarTrailing) { Button("저장", action: save).disabled(!moved || busy).accessibilityIdentifier("saveOrder") }
      }
    }
    .interactiveDismissDisabled(moved)
    .onAppear { if parts.isEmpty { parts = Self.parts(what, store.groups) } }
  }

  private var title: String { if case .sessions(let folder) = what { "\(folder.project.name) 세션 순서" } else { "폴더 순서" } }

  static func parts(_ what: What, _ groups: [FolderGroup]) -> [Part] {
    switch what {
    case .folders: groups.map { Part(id: $0.id, name: $0.hasHead ? $0.name : nil, rows: $0.folders.map { Row(id: $0.id, name: $0.project.name) }) }
    case .sessions(let folder): [Part(id: folder.id, name: nil, rows: folder.rows.filter { $0.depth == 0 }.map { Row(id: $0.id, name: $0.item.thread.title) })]
    }
  }

  private func save() {
    guard !busy, let client = store.client else { return }
    busy = true
    let ids = parts.flatMap(\.rows).map(\.id)
    let kind = if case .folders = what { "projects" } else { "threads" }
    Task {
      do {
        try await client.order(kind, ids)
        await store.load()
        dismiss()
      } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      busy = false
    }
  }
}
