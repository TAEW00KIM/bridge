import SwiftUI

/// A folder of the Mac becomes a project. Nothing is made or changed in it.
struct NewFolderView: View {
  @Environment(BridgeStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var here: MacFolder?
  @State private var name = ""
  @State private var group = FolderGroup.usual
  @State private var problem = ""
  @State private var busy = false

  private var known: Project? { store.projects.first { $0.cwd == here?.current } }

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if let here {
            Text(Self.short(here.current)).font(Letters.command).foregroundStyle(Theme.text2).padding(.vertical, 10).accessibilityIdentifier("here")
            if let parent = here.parent { row("위 폴더로", "arrow.up", false) { open(parent) } }
            ForEach(here.entries) { one in row(one.name, "folder", one.isGit) { open(one.path) } }
            if here.entries.isEmpty { Text("안에 다른 폴더가 없습니다.").font(Letters.label).foregroundStyle(Theme.text2).padding(.vertical, 10) }
          }
        }
        .padding(.horizontal, Theme.side).padding(.bottom, 20)
      }
      .scrollDismissesKeyboard(.interactively)
      .background(Theme.paper)
      .overlay { if here == nil { if problem.isEmpty { ProgressView() } else { VStack(spacing: 12) { Text(problem).foregroundStyle(Theme.text2); Button("다시 연결") { open(nil) }.buttonStyle(Tall()).foregroundStyle(Theme.ink) }.padding(Theme.side) } } }
      .safeAreaInset(edge: .bottom, spacing: 0) { if here != nil { end } }
      .navigationTitle("새 폴더").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기") { dismiss() } } }
    }
    .task { if here == nil { await load(nil) } }
  }

  private var end: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !problem.isEmpty { Text(problem).font(Letters.meta).foregroundStyle(Theme.danger) }
      if let known { Text("이미 \"\(known.name)\" 폴더로 들어 있습니다.").font(Letters.meta).foregroundStyle(Theme.text2) }
      HStack {
        TextField("이름", text: $name).font(Letters.answer).autocorrectionDisabled().disabled(busy).accessibilityIdentifier("folderName")
        Picker("그룹", selection: $group) { ForEach(FolderGroup.names, id: \.self) { Text($0).tag($0) } }.tint(Theme.ink)
      }
      .padding(.leading, 14).frame(minHeight: 46).background(Theme.soft, in: .rect(cornerRadius: Radius.button))
      Button("이 폴더 넣기") { add() }.buttonStyle(BlockButton(filled: true)).disabled(busy || known != nil || name.trimmingCharacters(in: .whitespaces).isEmpty)
    }
    .padding(.horizontal, Theme.side).padding(.vertical, 10).fades(.bottom)
  }

  private func row(_ title: String, _ symbol: String, _ git: Bool, _ action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: symbol).foregroundStyle(Theme.text3).frame(width: 22)
        Text(title).foregroundStyle(Theme.ink).lineLimit(1)
        Spacer(minLength: 0)
        if git { Text("git").font(Letters.meta).foregroundStyle(Theme.text3) }
      }
      .font(Letters.answer).frame(minHeight: 46).contentShape(.rect)
    }
    .buttonStyle(.plain).disabled(busy)
  }

  static func short(_ path: String) -> String { path.replacing(/^\/Users\/[^\/]+/, with: "~") }

  private func open(_ path: String?) {
    guard !busy else { return }
    busy = true
    problem = ""
    Task { await load(path) }
  }

  private func load(_ path: String?) async {
    guard let client = store.client else { return }
    busy = true
    defer { busy = false }
    do {
      let found = try await client.folder(path)
      here = found
      name = (found.current as NSString).lastPathComponent
      problem = ""
    } catch is CancellationError {} catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
  }

  private func add() {
    guard !busy, let client = store.client, let here else { return }
    busy = true
    Task {
      do {
        try await client.add(folder: here.current, name: name.trimmingCharacters(in: .whitespaces), group: group)
        await store.load()
        dismiss()
      } catch { problem = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
      busy = false
    }
  }
}
