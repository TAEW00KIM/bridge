import SwiftUI

/// What the agent has learned to do, by its name. Chosen it stands before the message, as on the Mac.
struct Skill: Decodable, Equatable, Sendable, Identifiable {
  let name: String
  let description: String
  let providers: [String]
  let path: String
  var id: String { path }

  /// Those this agent knows, each name once: the first is the one of the project.
  static func known(_ all: [Skill], to provider: String?) -> [Skill] {
    var seen: Set<String> = []
    return all.filter { (provider.map($0.providers.contains) ?? true) && seen.insert($0.name).inserted }
  }
  /// Before what is written already. One that stood there gives way.
  static func put(_ name: String, before draft: String) -> String {
    let rest = draft.replacing(/^\s*\/[^\s\/]+(\s+|$)/, with: "", maxReplacements: 1)
    return "/\(name) \(rest)"
  }
}

struct SkillsView: View {
  let session: SessionInfo
  let onPick: (String) -> Void
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var found: [Skill]?
  @State private var search = ""
  @State private var problem = ""

  var body: some View {
    let shown = (found ?? []).filter { Finder.matches(search, "\($0.name) \($0.description)") }
    NavigationStack {
      List(shown) { skill in
        Button { onPick(skill.name); dismiss() } label: {
          VStack(alignment: .leading, spacing: 3) {
            Text(skill.name).font(Letters.answer).foregroundStyle(Theme.ink)
            if !skill.description.isEmpty { Text(skill.description).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(2) }
          }
          .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityIdentifier("skill").listRowBackground(Theme.paper).listRowSeparator(.hidden)
      }
      .listStyle(.plain).scrollContentBackground(.hidden).background(Theme.paper)
      .searchable(text: $search, prompt: "스킬 찾기")
      .overlay {
        if found == nil { if problem.isEmpty { ProgressView() } else { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) } }
        else if shown.isEmpty { Text(search.isEmpty ? "이 세션에서 쓸 수 있는 스킬이 없습니다." : "찾은 스킬이 없습니다.").foregroundStyle(Theme.text2) }
      }
      .navigationTitle("스킬").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
    .task {
      guard let client = store.client else { return }
      do { found = Skill.known(try await client.skills(of: session.projectID), to: session.provider) } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
    }
  }
}
