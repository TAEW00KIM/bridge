import Foundation

/// The sidebar of the Mac (src/components/Sidebar.tsx): groups, in them the folders of the projects, in those the
/// sessions with the ones they started below them. Names, order and rules are the same; change both together.
struct FolderGroup: Equatable, Sendable, Identifiable {
  static let names = ["Main", "회사", "개발", "학교", "생활"]
  /// A project without a group belongs here.
  static let usual = "개발"

  let name: String
  let folders: [Folder]
  var id: String { "group \(name)" }
  /// The first group stands on top without a line of its own.
  var hasHead: Bool { name != Self.names[0] }
  var items: [BoardItem] { folders.flatMap { $0.rows.map(\.item) } }
}

struct Folder: Equatable, Sendable, Identifiable {
  struct Row: Equatable, Sendable, Identifiable {
    let item: BoardItem
    let depth: Int
    /// The session it was started from, when that one lies in another folder.
    var from: String?
    var id: String { item.id }
  }
  let project: Project
  let rows: [Row]
  var id: String { project.id }
}

enum Folders {
  /// `items` in the order of the Mac. With words to look for, only what has them, and no empty folder.
  static func groups(_ projects: [Project], _ items: [BoardItem], finding words: String = "") -> [FolderGroup] {
    let q = words.trimmingCharacters(in: .whitespacesAndNewlines)
    // A bot's conversations are reached through the bot.
    let own = Dictionary(grouping: items.filter { $0.thread.botID == nil }) { $0.thread.projectID }
    let byID = Dictionary(items.map { ($0.id, $0.thread) }) { a, _ in a }
    let folders = all(projects, items).compactMap { project -> Folder? in
      let inside = (own[project.id] ?? []).filter { Finder.matches(q, "\(project.name) \($0.thread.title)") }
      return !q.isEmpty && inside.isEmpty ? nil : Folder(project: project, rows: rows(inside, byID))
    }
    return FolderGroup.names.compactMap { name in
      let mine = folders.filter { group(of: $0.project) == name }
      return mine.isEmpty ? nil : FolderGroup(name: name, folders: mine)
    }
  }

  static func group(of project: Project) -> String {
    project.group.flatMap { FolderGroup.names.contains($0) ? $0 : nil } ?? FolderGroup.usual
  }

  /// Also those only a session tells of: the list of projects can be older than the list of sessions, or not have come.
  private static func all(_ projects: [Project], _ items: [BoardItem]) -> [Project] {
    var known = Set(projects.map(\.id))
    return projects + items.compactMap(\.project).filter { known.insert($0.id).inserted }
  }

  private static func rows(_ items: [BoardItem], _ everyone: [String: SessionInfo]) -> [Folder.Row] {
    let ids = Set(items.map(\.id))
    func above(_ item: BoardItem) -> String? { item.thread.parentID.flatMap { $0 != item.id && ids.contains($0) ? $0 : nil } }
    let children = Dictionary(grouping: items.filter { above($0) != nil }) { above($0) ?? "" }
    var out: [Folder.Row] = []
    var done: Set<String> = []
    func add(_ item: BoardItem, _ depth: Int) {
      guard done.insert(item.id).inserted else { return }
      let parent = depth == 0 ? item.thread.parentID.flatMap { everyone[$0] } : nil
      out.append(Folder.Row(item: item, depth: depth, from: parent.flatMap { $0.projectID != item.thread.projectID ? $0.title : nil }))
      for child in children[item.id] ?? [] { add(child, depth + 1) }
    }
    for item in items where above(item) == nil { add(item, 0) }
    // Two that name each other as the one above.
    for item in items { add(item, 0) }
    return out
  }
}
