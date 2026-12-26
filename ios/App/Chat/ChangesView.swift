import SwiftUI

/// What has changed in the folder of a session and is not committed, file by file.
struct ChangesView: View {
  let session: SessionInfo
  let client: BridgeClient
  @Environment(\.dismiss) private var dismiss
  @State private var found: GitState?
  @State private var files: [FileDiff] = []
  /// Named by git as new, without a content to show.
  @State private var others: [String] = []
  @State private var open: Set<Int> = []
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if let found, found.isGit {
            Text(found.branch).font(Letters.meta).foregroundStyle(Theme.text3).padding(.horizontal, Theme.side).padding(.vertical, 8)
            if found.truncated { Text(found.unread ? "맥이 변경 내용을 읽지 못했습니다. 바뀐 파일이 더 있을 수 있습니다." : "변경이 길어 앞부분만 보입니다. 마지막 파일은 중간에서 끊깁니다.").font(Letters.meta).foregroundStyle(Theme.text2).padding(.horizontal, Theme.side).padding(.bottom, 8) }
            ForEach(files) { file in
              head(file)
              if open.contains(file.id) { ForEach(file.lines) { line($0) } }
            }
            ForEach(others, id: \.self) { path in name(path).padding(.horizontal, Theme.side).frame(minHeight: 44) }
          }
        }
        .padding(.bottom, 30)
      }
      .background(Theme.paper)
      .refreshable { await load() }
      .overlay {
        if !problem.isEmpty { Text(problem).foregroundStyle(Theme.text2).padding(Theme.side) }
        else if let found { if !found.isGit { Text("git으로 관리하지 않는 폴더입니다.").foregroundStyle(Theme.text2) } else if files.isEmpty, others.isEmpty, !found.unread { Text("커밋하지 않은 변경이 없습니다.").foregroundStyle(Theme.text2) } }
        else { ProgressView() }
      }
      .navigationTitle("변경 내용").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
    .task { await load() }
  }

  private func load() async {
    do {
      let now = try await client.changes(of: session)
      let read = await Self.read(now)
      found = now
      (files, others) = read
      if files.count == 1 { open = [files[0].id] }
      problem = ""
    } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
  }

  @concurrent private static func read(_ state: GitState) async -> ([FileDiff], [String]) {
    let files = FileDiff.read(state.diff)
    return (files, FileDiff.others(state.changedFiles, beside: files))
  }

  private func name(_ path: String) -> some View {
    let parts = path.split(separator: "/")
    return VStack(alignment: .leading, spacing: 2) {
      Text(parts.last.map(String.init) ?? path).font(Letters.label).foregroundStyle(Theme.ink).lineLimit(1)
      if parts.count > 1 { Text(parts.dropLast().joined(separator: "/")).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.head) }
    }
  }

  private func head(_ file: FileDiff) -> some View {
    let shows = open.contains(file.id)
    return Button { if open.remove(file.id) == nil { open.insert(file.id) } } label: {
      HStack(spacing: 10) {
        name(file.path)
        Spacer(minLength: 0)
        if file.added > 0 { Text("+\(file.added)").foregroundStyle(Theme.text2) }
        if file.gone > 0 { Text("-\(file.gone)").foregroundStyle(Theme.text2) }
        if !file.lines.isEmpty { Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text3).rotationEffect(.degrees(shows ? 90 : 0)) }
      }
      .font(Letters.meta.monospacedDigit()).padding(.horizontal, Theme.side).padding(.vertical, 8).frame(minHeight: 44).contentShape(.rect)
    }
    .buttonStyle(.plain).disabled(file.lines.isEmpty).accessibilityIdentifier("changed")
    .accessibilityLabel("\(file.path), \(file.added)줄 더함, \(file.gone)줄 뺌").accessibilityValue(shows ? "펼침" : "접음")
  }

  /// Lines are broken and not scrolled aside: on a phone the sign at the beginning would be out of sight.
  private func line(_ line: FileDiff.Line) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Text(line.kind == .added ? "+" : line.kind == .gone ? "-" : " ").foregroundStyle(Theme.text3)
      Text(line.text.isEmpty ? " " : line.text).foregroundStyle(line.kind == .place ? Theme.text3 : line.kind == .gone ? Theme.text2 : Theme.ink).frame(maxWidth: .infinity, alignment: .leading)
    }
    .font(Letters.code).padding(.horizontal, Theme.side).padding(.vertical, line.kind == .place ? 6 : 1)
    .background(line.kind == .added ? Theme.added : line.kind == .gone ? Theme.gone : Theme.paper)
    .accessibilityElement(children: .combine)
  }
}
