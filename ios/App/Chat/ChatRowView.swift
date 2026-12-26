import SwiftUI

struct ChatActions {
  var copy: (String) -> Void
  var retry: (String) -> Void
  var discard: (String) -> Void
  var showTools: (String) -> Void
  var unfold: (String) -> Void
  var again: (String) -> Void
  var showReport: (ChildReport) -> Void
  var showPicture: (PictureOf) -> Void
  var pickText: (String) -> Void
  var showCode: (CodeOf) -> Void
  var openFile: (String) -> Void
  var askAgain: (String) -> Void
  /// Of a message that waits: at once, or not at all.
  var settleQueued: (String, Bool) -> Void
  var openSession: (String) -> Void
  var showSent: (Sent) -> Void
  var rewind: (String) -> Void
  var actOnCard: (String, CardAct) -> Void
}

/// Words at the end of a line that can be touched, with room for the finger around them.
private struct InLine: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.fontWeight(.semibold).foregroundStyle(Theme.ink).opacity(configuration.isPressed ? 0.5 : 1).frame(minHeight: 32).contentShape(.rect.inset(by: -6))
  }
}

/// Drawn again only when its own content changes: while an answer arrives, the rest of the list stays as it is.
struct ChatRowView: View, Equatable {
  let row: ChatRow
  let actions: ChatActions

  nonisolated static func == (a: ChatRowView, b: ChatRowView) -> Bool { a.row == b.row }

  var body: some View {
    content
      .environment(\.showPicture, actions.showPicture)
      .environment(\.showCode, actions.showCode)
      .environment(\.openURL, OpenURLAction { url in
        guard let path = FileLink.path(url) else { return .systemAction }
        actions.openFile(path)
        return .handled
      })
      .font(Letters.answer)
      .foregroundStyle(Theme.ink)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.top, gap)
  }

  private var gap: CGFloat {
    switch row.kind {
    case .day: 24
    case .user, .outgoing, .report, .sent, .queued, .card: Space.turn
    case .tools, .thinking: 18
    case .step, .allSteps: 0
    case .thought: 4
    case .note, .failed, .went: 14
    default: Space.row
    }
  }

  @ViewBuilder private var content: some View {
    switch row.kind {
    case .day(let d): Text(Say.day(d)).font(Letters.meta).foregroundStyle(Theme.text3).frame(maxWidth: .infinity)
    case .note(let text): Text(text).font(Letters.meta).foregroundStyle(Theme.text3)
    case .card(let card):
      CardView(card: card, onCheck: { actions.actOnCard(card.id, CardAct(type: "toggle_check", itemId: $0, checked: $1)) }, onAction: { actions.actOnCard(card.id, CardAct(type: "trigger", actionId: $0.id)) }, onDismiss: { actions.actOnCard(card.id, CardAct(type: "dismiss")) })
    case .went(let text, let to):
      Button { if let to { actions.openSession(to) } } label: {
        HStack(spacing: 4) {
          Text(text).multilineTextAlignment(.leading)
          if to != nil { Image(systemName: "chevron.right").imageScale(.small) }
        }
        .font(Letters.meta).foregroundStyle(Theme.text3).frame(minHeight: 32).contentShape(.rect)
      }
      .buttonStyle(.plain).disabled(to == nil).accessibilityHint(to == nil ? "" : "그 세션으로 갑니다").accessibilityIdentifier("went")
    case .expired(let text, let last):
      VStack(alignment: .leading, spacing: 0) {
        Text(text).font(Letters.meta).foregroundStyle(Theme.text3)
        if last { Button("다시 묻게 하기") { actions.askAgain(text) }.font(Letters.link).foregroundStyle(Theme.accent).frame(minHeight: 40).accessibilityIdentifier("askAgain") }
      }
    case .speaker(let name): Text(name).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text2)
    case .failed(let text): Text(text).font(Letters.label).foregroundStyle(Theme.danger)
    case .user(let text, let files):
      Mine(text: text, files: files)
        // Only the bubble is lifted, not the empty half of the row beside it.
        .contentShape(.contextMenuPreview, .rect(cornerRadius: Radius.mine))
        .contextMenu { copy; Button("다시 보내기", systemImage: "arrow.up") { actions.again(row.turnID) }; Button("여기로 되돌리기", systemImage: "arrow.uturn.backward") { actions.rewind(row.turnID) } }
        .modifier(ToTheRight())
    case .outgoing(let out): OutgoingView(out: out, actions: actions)
    case .sent(let one): SentView(one: one, actions: actions).contextMenu { copy }
    case .queued(let message, let from):
      VStack(alignment: .leading, spacing: 4) {
        if let from { SentView(one: from, actions: actions).opacity(0.7) } else { Mine(text: message.prompt, files: [], faint: true).modifier(ToTheRight()) }
        HStack(spacing: 14) {
          Text("하는 일이 끝나면 전달됩니다").foregroundStyle(Theme.text3)
          Button("바로 보내기") { actions.settleQueued(message.id, true) }.accessibilityIdentifier("queueSend")
          Button("취소") { actions.settleQueued(message.id, false) }.accessibilityIdentifier("queueDrop")
        }
        .buttonStyle(InLine()).font(Letters.meta).lineLimit(1).frame(maxWidth: .infinity, alignment: .trailing)
      }
    case .thinking(let since):
      HStack(spacing: 8) {
        StateMark(.works)
        Text("생각하는 중")
        if let since { Elapsed(since: since).foregroundStyle(Theme.text3) }
      }
      .font(Letters.label).foregroundStyle(Theme.text2).accessibilityElement(children: .combine)
    case .report(let report):
      Button { actions.showReport(report) } label: {
        VStack(alignment: .leading, spacing: 2) {
          Text("\(report.title)\(report.more > 0 ? " 외 \(report.more)건" : "") 보고\(report.status.isEmpty ? "" : ", \(report.status)")").font(Letters.link).foregroundStyle(Theme.text2)
          Text(report.body).font(Letters.label).foregroundStyle(Theme.text3).lineLimit(2).multilineTextAlignment(.leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityHint("보고 전체를 엽니다")
    case .tools(let id, let count, let errors, let live, let open):
      Button { actions.unfold(id) } label: {
        HStack(alignment: .center, spacing: 8) {
          if live != nil { StateMark(.works) }
          Text(live?.summary ?? (count == 0 ? "생각한 내용" : "도구 \(count)번 사용\(errors > 0 ? "," : "")")).font(live == nil ? .subheadline : .system(.footnote, design: .monospaced)).lineLimit(1).truncationMode(.middle)
          if live != nil { Text("\(count)번째").foregroundStyle(Theme.text3).layoutPriority(1) }
          if errors > 0 { Text("오류 \(errors)번").foregroundStyle(Theme.danger).layoutPriority(1) }
          Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(Theme.text3).rotationEffect(.degrees(open ? 90 : 0)).animation(Motion.unfold.animation, value: open)
        }
        .font(Letters.label).foregroundStyle(live == nil ? Theme.text3 : Theme.text2)
        .frame(minHeight: 32).contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(live.map { "지금 \($0.summary), 도구 \(count)번째" } ?? (count == 0 ? "생각한 내용" : "도구 \(count)번 사용\(errors > 0 ? ", 오류 \(errors)번" : "")"))
      .accessibilityHint(open ? "접습니다" : "한 일을 펼칩니다")
      .contextMenu { Button("모두 보기", systemImage: "list.bullet") { actions.showTools(id) } }
    case .step(let tool):
      Text(tool.summary).font(Letters.code).foregroundStyle(tool.status == "error" ? Theme.danger : Theme.text2)
        .lineLimit(1).truncationMode(.middle).frame(minHeight: 26)
    case .allSteps(let count):
      Button("모두 보기 (\(count))") { actions.showTools(row.turnID) }.font(Letters.link).foregroundStyle(Theme.text2).frame(minHeight: 40)
    case .thought(let text): Text(text).font(Letters.label).foregroundStyle(Theme.text2).lineSpacing(3).contextMenu { Button("생각 복사", systemImage: "doc.on.doc") { UIPasteboard.general.string = text } }
    case .block(let block):
      if case .code = block { MDBlockView(block: block) } else if case .picture = block { MDBlockView(block: block) } else { MDBlockView(block: block).lineSpacing(Space.line).contextMenu { copy } }
    }
  }

  @ViewBuilder private var copy: some View {
    Button("전체 복사", systemImage: "doc.on.doc") { actions.copy(row.turnID) }
    Button("골라서 복사", systemImage: "selection.pin.in.out") { actions.pickText(row.turnID) }
  }
}

/// As wide as its words. The row puts it to the right and keeps the left free.
private struct Mine: View {
  let text: String
  let files: [Attachment]
  var local: [Enclosed] = []
  var faint = false

  var body: some View {
    VStack(alignment: .trailing, spacing: 6) {
      ForEach(files.filter(\.isImage)) { PictureView(path: $0.path, label: $0.name).frame(maxWidth: 180) }
      ForEach(Array(local.enumerated()), id: \.offset) { _, one in
        if let name = one.name { Text(name).font(Letters.meta).foregroundStyle(Theme.text2) } else { LocalPicture(data: one.data) }
      }
      ForEach(files.filter { !$0.isImage }) { Text($0.name).font(Letters.meta).foregroundStyle(Theme.text2) }
      if !text.isEmpty {
        Text(text).lineSpacing(4).padding(.horizontal, 16).padding(.vertical, 12).background(Theme.mine, in: .rect(cornerRadius: Radius.mine))
      }
    }
    .opacity(faint ? 0.6 : 1)
  }
}

/// What another session wrote: no bubble, that is for the user's own words. Its name leads there, its text opens whole.
private struct SentView: View {
  let one: Sent
  let actions: ChatActions

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Button { if let id = one.from { actions.openSession(id) } } label: {
        HStack(spacing: 4) {
          Text(one.line).lineLimit(1)
          if one.name != nil { Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(Theme.text3) }
        }
        .font(Letters.link).foregroundStyle(Theme.text2).frame(minHeight: 32).contentShape(.rect)
      }
      .buttonStyle(.plain).disabled(one.name == nil).accessibilityHint(one.name == nil ? "" : "보낸 세션을 엽니다").accessibilityIdentifier("sentFrom")
      if !one.text.isEmpty {
        Button { actions.showSent(one) } label: {
          Text(one.text).font(Letters.label).foregroundStyle(Theme.text2).lineSpacing(3).lineLimit(4).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityHint("전체를 엽니다").accessibilityIdentifier("sentText")
      }
      ForEach(one.files.filter(\.isImage)) { PictureView(path: $0.path, label: $0.name).frame(maxWidth: 180) }
      ForEach(one.files.filter { !$0.isImage }) { Text($0.name).font(Letters.meta).foregroundStyle(Theme.text3) }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

private struct ToTheRight: ViewModifier {
  func body(content: Content) -> some View { content.padding(.leading, 52).frame(maxWidth: .infinity, alignment: .trailing) }
}

private struct LocalPicture: View {
  let data: Data
  @State private var image: UIImage?

  var body: some View {
    Group { if let image { Image(uiImage: image).resizable().scaledToFill() } else { Rectangle().fill(Theme.soft) } }
      .frame(width: 120, height: 120).clipShape(.rect(cornerRadius: Radius.code))
      .task { image = await Task.detached { PictureStore.decode(data, side: 360) }.value }
      .accessibilityLabel("보내는 사진")
  }
}

private struct OutgoingView: View {
  let out: Outgoing
  let actions: ChatActions
  @State private var slow = false

  var body: some View {
    VStack(alignment: .trailing, spacing: 4) {
      Mine(text: out.text, files: [], local: out.pictures, faint: slow && out.state == .sending).modifier(ToTheRight())
        // Said only when it takes long: nearly every message is there at once.
        .task(id: out.state) { slow = false; if out.state == .sending { try? await Task.sleep(for: .seconds(1.5)); slow = !Task.isCancelled } }
      if case .failed(let why) = out.state {
        Text(why).font(Letters.meta).foregroundStyle(Theme.danger)
        HStack(spacing: 20) {
          Button("지우기") { actions.discard(out.id) }.foregroundStyle(Theme.text2)
          Button("다시 보내기") { actions.retry(out.id) }.fontWeight(.semibold)
        }
        .font(Letters.label).frame(minHeight: 44)
      }
    }
  }
}
