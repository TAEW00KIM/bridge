import Observation
import SwiftUI

@MainActor @Observable final class ShareModel {
  enum Phase: Equatable { case reading, ready, sending(String), sent, stuck(String) }
  private(set) var phase = Phase.reading
  private(set) var sessions: [ShareClient.Session] = []
  private(set) var taken = ShareItems.Taken()
  var words = ""
  var chosen: String?
  var problem = ""

  @ObservationIgnored private var client: ShareClient?
  @ObservationIgnored private var uploaded: [UUID: String] = [:]
  /// The number of a message belongs to what is in it and where it goes: sent again unchanged it counts once.
  @ObservationIgnored private var numbered: (what: String, id: String)?

  var target: ShareClient.Session? { sessions.first { $0.id == chosen } }
  var canSend: Bool { phase == .ready && target != nil && (!taken.things.isEmpty || !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }

  func start(_ items: [NSExtensionItem], _ folder: URL) async {
    guard let address = Common.address.flatMap(BridgeAddress.init) else { return phase = .stuck("브릿지 앱을 한 번 열어 주세요. 그 뒤로 여기서 보낼 수 있습니다.") }
    guard let key = KeyStore.load(host: address.url.absoluteString) else { return phase = .stuck("브릿지 앱을 열어 이 iPhone을 맥에 등록해 주세요.") }
    let client = ShareClient(address, key)
    self.client = client
    // Handed over once and read only there.
    nonisolated(unsafe) let items = items
    async let things = ShareItems.take(items, into: folder)
    async let found = client.sessions()
    taken = await things
    words = taken.words.joined(separator: "\n")
    problem = taken.left.first ?? ""
    do {
      sessions = try await found
      chosen = sessions.first { $0.id == Common.lastSession }?.id ?? sessions.first?.id
      phase = sessions.isEmpty ? .stuck("보낼 세션이 없습니다. 브릿지 앱에서 세션을 먼저 시작해 주세요.") : .ready
    } catch { phase = .stuck((error as? ShareClient.Failure)?.text ?? "맥에 연결하지 못했습니다.") }
  }

  func drop(_ thing: SharedThing) { taken.things.removeAll { $0.id == thing.id } }

  func send() async -> Bool {
    guard canSend, let client, let target else { return false }
    problem = ""
    do {
      for (i, thing) in taken.things.enumerated() where uploaded[thing.id] == nil {
        phase = .sending(taken.things.count > 1 ? "올리는 중 \(i + 1)/\(taken.things.count)" : "올리는 중")
        uploaded[thing.id] = try await client.upload(thing.file, name: thing.name)
      }
      phase = .sending("보내는 중")
      let paths = taken.things.compactMap { uploaded[$0.id] }
      let said = words.trimmingCharacters(in: .whitespacesAndNewlines)
      let text = said.isEmpty ? taken.things.contains { $0.small != nil } ? "이 사진을 봐 주세요." : "이 파일을 봐 주세요." : said
      let what = ([target.id, text] + paths).joined(separator: "\u{0}")
      if numbered?.what != what { numbered = (what, UUID().uuidString) }
      try await client.send(text, attachments: paths, id: numbered!.id, to: target)
      phase = .sent
      return true
    } catch {
      problem = (error as? ShareClient.Failure)?.text ?? "보내지 못했습니다."
      phase = .ready
      return false
    }
  }
}

struct ShareView: View {
  @State var model: ShareModel
  let onClose: () -> Void
  @State private var choosing = false
  @FocusState private var writing: Bool

  private var busy: Bool { if case .sending = model.phase { true } else { false } }

  var body: some View {
    NavigationStack {
      Group {
        switch model.phase {
        case .reading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .stuck(let why): Text(why).foregroundStyle(Theme.text2).multilineTextAlignment(.center).padding(Theme.side).frame(maxWidth: .infinity, maxHeight: .infinity)
        case .sent: Label("보냈습니다", systemImage: "checkmark").foregroundStyle(Theme.ink).frame(maxWidth: .infinity, maxHeight: .infinity)
        default: form
        }
      }
      .background(Theme.paper.ignoresSafeArea())
      .navigationTitle("브릿지로 보내기").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("닫기", action: onClose).disabled(busy) } }
      .navigationDestination(isPresented: $choosing) { SessionList(sessions: model.sessions, chosen: model.chosen) { model.chosen = $0; choosing = false } }
    }
    .tint(Theme.ink)
  }

  private var form: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        if !model.taken.things.isEmpty {
          ScrollView(.horizontal) { HStack(spacing: 8) { ForEach(model.taken.things) { thing($0) } } }.scrollIndicators(.hidden)
        }
        Button { choosing = true } label: {
          HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
              Text(model.target?.title ?? "세션 고르기").font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(1)
              Text(model.target?.folder ?? "").font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(Theme.text3)
          }
          .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityHint("보낼 세션을 고릅니다").accessibilityIdentifier("shareTarget")
        if let target = model.target, target.waits || target.works { Text(target.waits ? "이 세션은 내 답을 기다리고 있습니다. 거기에 답하고 일이 끝나면 전달됩니다." : "지금 하는 일이 끝나면 전달됩니다.").font(Letters.label).foregroundStyle(Theme.text2) }
        TextField("덧붙일 말", text: $model.words, axis: .vertical).lineLimit(3...10).focused($writing)
          .font(Letters.answer).padding(14).background(Theme.soft, in: .rect(cornerRadius: Radius.button)).accessibilityIdentifier("shareWords")
      }
      .padding(Theme.side).disabled(busy)
    }
    .scrollDismissesKeyboard(.interactively)
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(alignment: .leading, spacing: 8) {
        if !model.problem.isEmpty { Text(model.problem).font(Letters.label).foregroundStyle(Theme.danger) }
        Button { writing = false; Task { if await model.send() { try? await Task.sleep(for: .seconds(0.7)); onClose() } } } label: {
          if case .sending(let what) = model.phase { HStack(spacing: 8) { ProgressView().tint(Theme.paper); Text(what) } } else { Text("보내기") }
        }
        .buttonStyle(BlockButton(filled: true)).disabled(!model.canSend).accessibilityIdentifier("shareSend")
      }
      .padding(.horizontal, Theme.side).padding(.vertical, 10).background(Theme.paper)
    }
  }

  private func thing(_ one: SharedThing) -> some View {
    ZStack(alignment: .topTrailing) {
      if let small = one.small { Image(uiImage: small).resizable().scaledToFill().frame(width: 88, height: 88).clipShape(.rect(cornerRadius: 12)).accessibilityLabel("사진") }
      else {
        VStack(alignment: .leading) { Image(systemName: "doc").foregroundStyle(Theme.text2); Spacer(minLength: 0); Text(one.name).font(.caption2).foregroundStyle(Theme.ink).lineLimit(2).truncationMode(.middle) }
          .padding(10).frame(width: 120, height: 88, alignment: .leading).background(Theme.soft, in: .rect(cornerRadius: 12))
      }
      Button { model.drop(one) } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.white).frame(width: 22, height: 22).background(.black.opacity(0.55), in: .circle).padding(5).frame(width: 44, height: 44, alignment: .topTrailing).contentShape(.rect) }
        .buttonStyle(.plain).accessibilityLabel("\(one.small == nil ? one.name : "사진") 빼기")
    }
  }
}

private struct SessionList: View {
  let sessions: [ShareClient.Session]
  let chosen: String?
  let onPick: (String) -> Void
  @State private var search = ""

  var body: some View {
    List(sessions.filter { Finder.matches(search, "\($0.folder) \($0.title)") }) { one in
      Button { onPick(one.id) } label: {
        HStack {
          VStack(alignment: .leading, spacing: 3) {
            Text(one.title).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(1)
            Text(one.waits ? "\(one.folder), 내 답을 기다림" : one.folder).font(Letters.meta).foregroundStyle(Theme.text3).lineLimit(1)
          }
          Spacer(minLength: 0)
          if one.id == chosen { Image(systemName: "checkmark").foregroundStyle(Theme.ink) }
        }
        .contentShape(.rect)
      }
      .buttonStyle(.plain).accessibilityIdentifier("shareSession").listRowBackground(Theme.paper).listRowSeparator(.hidden)
    }
    .listStyle(.plain).scrollContentBackground(.hidden).background(Theme.paper)
    .searchable(text: $search, prompt: "세션 찾기")
    .navigationTitle("세션").navigationBarTitleDisplayMode(.inline)
  }
}
