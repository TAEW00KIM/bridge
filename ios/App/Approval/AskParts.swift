import SwiftUI

typealias Settle = (Ask, @escaping @Sendable () async throws -> Void) async -> String?

/// What is asked, in full or cut to some lines. When it is cut, the screen says so.
struct AskText: View {
  let ask: Ask
  var lines: Int?
  var onWhole: () -> Void = {}

  private var cut: Int? {
    guard let lines, let command = ask.command else { return nil }
    let n = Ask.steps(command).split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { $0 + 1 + $1.count / 38 }
    return n > lines || !ask.besides.isEmpty ? n : nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let command = ask.command {
        Text(Ask.steps(command)).font(Letters.command).foregroundStyle(Theme.ink).lineLimit(lines)
          .frame(maxWidth: .infinity, alignment: .leading).padding(12).background(Theme.soft, in: .rect(cornerRadius: Radius.code))
      } else {
        Text(ask.isQuestion ? ask.questions?.first?.question ?? ask.title : ask.title).font(Letters.answer).foregroundStyle(Theme.ink).lineLimit(lines)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      if cut != nil { Button("요청 전체 보기", action: onWhole).font(Letters.link).foregroundStyle(Theme.accent).frame(minHeight: 32) }
    }
  }
}

/// Refuse, allow, or answer. Leave goes through Face ID here and nowhere else.
struct AskButtons: View {
  let ask: Ask
  let client: BridgeClient
  let settle: Settle
  var onQuestion: () -> Void = {}
  var onDone: () -> Void = {}
  @State private var problem = ""
  @State private var busy = false
  /// Leave has been given and is on its way.
  @State private var goes = false
  /// The next request comes up in the place of the one before. A second tap meant for that one must not answer it.
  @State private var ready = false
  @State private var allowed = 0
  @State private var refused = 0

  var body: some View {
    VStack(spacing: 4) {
      if !problem.isEmpty { Text(problem).font(Letters.label).foregroundStyle(Theme.danger).frame(maxWidth: .infinity, alignment: .leading) }
      if ask.isQuestion {
        Button("답하기", action: onQuestion).buttonStyle(BlockButton(filled: true)).accessibilityIdentifier("answer")
      } else {
        VStack(spacing: 4) {
          HStack(spacing: 10) {
            Button("거절") { run { [client, ask] in try await client.refuse(ask) } }.buttonStyle(BlockButton()).accessibilityIdentifier("refuse")
            if let once = ask.once { Button("이번만 허용") { allow(once) }.buttonStyle(BlockButton(filled: true)).accessibilityIdentifier("allow") }
          }
          ForEach(ask.further) { option in
            Button(option.said) { allow(option) }
              .font(Letters.link).foregroundStyle(Theme.text2).frame(maxWidth: .infinity, minHeight: Space.touch)
          }
        }
        // In the place of the buttons, which keep their room: nothing above them moves.
        .opacity(goes ? 0 : 1).accessibilityHidden(goes)
        .overlay(alignment: .top) {
          if goes {
            HStack(spacing: 8) { StateMark(.works); Text("실행 중").font(Letters.action).foregroundStyle(Theme.ink) }
              .frame(maxWidth: .infinity, minHeight: 48).accessibilityElement(children: .combine)
          }
        }
      }
    }
    .disabled(busy)
    .task {
      try? await Task.sleep(for: .milliseconds(600))
      ready = true
    }
    // At once: two sets of words one through the other are read as neither.
    .animation(nil, value: goes)
    .sensoryFeedback(.success, trigger: allowed)
    .sensoryFeedback(.error, trigger: problem) { _, now in !now.isEmpty }
    .sensoryFeedback(.impact(weight: .light), trigger: refused)
  }

  private func run(allowing: Bool = false, _ send: @escaping @Sendable () async throws -> Void) {
    guard ready, allowing || !busy else { return }
    busy = true
    goes = allowing
    problem = ""
    Task {
      let failed = await settle(ask, send)
      busy = false
      if failed != nil { goes = false }
      if let failed { problem = failed; return }
      if allowing { allowed += 1 } else { refused += 1 }
      onDone()
    }
  }

  private func allow(_ option: Ask.Option) {
    // Two fingers can press two buttons before either is shown as pressed.
    guard ready, !busy else { return }
    busy = true
    problem = ""
    Task {
      switch await OwnerCheck.confirm(ask, option: option) {
      case .confirmed(let proof): run(allowing: true) { [client, ask] in try await client.allow(ask, proof) }
      case .cancelled: busy = false
      case .unavailable(let why): busy = false; problem = why
      }
    }
  }
}
