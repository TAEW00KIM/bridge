import SwiftUI

/// Laid flat into the conversation, between two thin lines and without a box of its own.
struct CardView: View {
  let card: Card
  let onCheck: (String, Bool) -> Void
  let onAction: (Card.Action) -> Void
  let onDismiss: () -> Void
  /// A touch meant once must not be told twice.
  @State private var told: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .firstTextBaseline) {
        Text(card.title).font(Letters.link).foregroundStyle(Theme.ink).accessibilityAddTraits(.isHeader)
        Spacer(minLength: 8)
        Button(action: onDismiss) { Image(systemName: "xmark").font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text3).frame(width: 44, height: 32, alignment: .trailing).contentShape(.rect) }
          .buttonStyle(.plain).accessibilityLabel("\(card.title) 닫기")
      }
      CardParts(parts: card.parts, card: card, told: told, onCheck: onCheck) { act in
        guard told == nil else { return }
        told = act.id
        onAction(act)
        Task { try? await Task.sleep(for: .seconds(2)); told = nil }
      }
    }
    .padding(.vertical, 12)
    .overlay(alignment: .top) { Theme.line.frame(height: 1) }
    .overlay(alignment: .bottom) { Theme.line.frame(height: 1) }
    .accessibilityElement(children: .contain).accessibilityIdentifier("card")
  }
}

private struct CardParts: View {
  let parts: [Card.Part]
  let card: Card
  let told: String?
  let onCheck: (String, Bool) -> Void
  let onAction: (Card.Action) -> Void
  @Environment(\.dynamicTypeSize) private var size

  var body: some View {
    VStack(alignment: .leading, spacing: 12) { ForEach(Array(parts.enumerated()), id: \.offset) { _, part in draw(part) } }
  }

  private func draw(_ part: Card.Part) -> AnyView {
    switch part {
    case .text(let text, let tone): AnyView(Text(text).lineSpacing(Space.line).foregroundStyle(Self.color(tone)))
    case .pairs(let items):
      AnyView(VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, one in
          let row = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
          row {
            Text(one.key ?? "").foregroundStyle(Theme.text3).frame(minWidth: 84, alignment: .leading)
            Text(one.value).foregroundStyle(Self.color(one.tone)).frame(maxWidth: .infinity, alignment: .leading)
          }
          .accessibilityElement(children: .combine)
        }
      }.font(Letters.label))
    case .numbers(let items):
      AnyView(LazyVGrid(columns: [GridItem(.adaptive(minimum: size.isAccessibilitySize ? 200 : 100), spacing: 16, alignment: .topLeading)], alignment: .leading, spacing: 12) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, one in
          VStack(alignment: .leading, spacing: 2) {
            Text(one.label ?? "").font(Letters.meta).foregroundStyle(Theme.text3)
            Text(one.value).font(.title3.weight(.semibold)).monospacedDigit().foregroundStyle(Self.color(one.tone))
            if let delta = one.delta, !delta.isEmpty { Text(delta).font(Letters.meta).foregroundStyle(Theme.text2) }
          }
          .accessibilityElement(children: .combine)
        }
      })
    case .table(let table, let caption):
      AnyView(VStack(alignment: .leading, spacing: 6) {
        if let caption, !caption.isEmpty { Text(caption).font(Letters.meta).foregroundStyle(Theme.text3) }
        MDBlockView(block: .table(table))
      })
    case .checks(let items):
      AnyView(VStack(alignment: .leading, spacing: 0) {
        ForEach(items) { one in
          let on = card.isOn(one)
          Button { onCheck(one.id, !on) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Image(systemName: on ? "checkmark.circle.fill" : "circle").foregroundStyle(on ? Theme.ink : Theme.text3)
              VStack(alignment: .leading, spacing: 2) {
                Text(one.label).foregroundStyle(on ? Theme.text2 : Theme.ink)
                if let note = one.note, !note.isEmpty { Text(note).font(Letters.meta).foregroundStyle(Theme.text3) }
              }
              .multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
          }
          .buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : []).accessibilityIdentifier("cardCheck")
        }
      })
    case .callout(let title, let body, let tone):
      AnyView(VStack(alignment: .leading, spacing: 4) {
        if let title, !title.isEmpty { Text(title).font(Letters.link).foregroundStyle(Self.color(tone)) }
        Text(body).font(Letters.label).foregroundStyle(Theme.text2)
      })
    case .code(let code, let language, let caption):
      AnyView(VStack(alignment: .leading, spacing: 6) {
        if let caption, !caption.isEmpty { Text(caption).font(Letters.meta).foregroundStyle(Theme.text3) }
        MDBlockView(block: .code(language: language, text: code))
      })
    case .diff(let file, let summary, let lines):
      AnyView(VStack(alignment: .leading, spacing: 6) {
        Text([file, summary].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", ")).font(Letters.meta).foregroundStyle(Theme.text2)
        ScrollView(.horizontal) {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
              Text(line.text.isEmpty ? " " : line.text).font(Letters.code).foregroundStyle(line.kind == "hunk" ? Theme.text3 : Theme.ink)
                .frame(maxWidth: .infinity, alignment: .leading).background(line.kind == "add" ? Theme.added : line.kind == "del" ? Theme.gone : .clear)
            }
          }
          .fixedSize(horizontal: true, vertical: false)
        }
        .scrollIndicators(.hidden)
      })
    case .actions(let items):
      AnyView(VStack(spacing: 8) {
        ForEach(items) { one in
          Button { onAction(one) } label: { Text(card.chosen == one.id ? "\(one.label) (고름)" : one.label).foregroundStyle(one.style == "danger" ? Theme.danger : one.style == "primary" ? Theme.paper : Theme.ink) }
            .buttonStyle(BlockButton(filled: one.style == "primary")).disabled(told != nil).accessibilityIdentifier("cardAction")
        }
      })
    case .section(let title, let shut, let inside):
      AnyView(CardSection(title: title, open: !shut) { CardParts(parts: inside, card: card, told: told, onCheck: onCheck, onAction: onAction) })
    }
  }

  private static func color(_ tone: String?) -> Color {
    switch tone {
    case "danger": Theme.danger
    case "muted": Theme.text2
    case "accent": Theme.accent
    default: Theme.ink
    }
  }
}

private struct CardSection<Inside: View>: View {
  let title: String?
  @State var open: Bool
  @ViewBuilder let inside: Inside

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let title, !title.isEmpty {
        Button { open.toggle() } label: {
          HStack(spacing: 6) { Text(title); Image(systemName: "chevron.right").imageScale(.small).rotationEffect(.degrees(open ? 90 : 0)); Spacer(minLength: 0) }
            .font(Letters.link).foregroundStyle(Theme.text2).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityValue(open ? "펼침" : "접음")
      }
      if open || (title ?? "").isEmpty { inside }
    }
  }
}
