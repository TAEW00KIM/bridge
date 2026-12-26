import SwiftUI

// How the blocks of an answer look.

private func styled(_ a: AttributedString) -> AttributedString {
  var out = a
  for run in a.runs {
    if run.link != nil { out[run.range].underlineStyle = .single; out[run.range].foregroundColor = Theme.accent }
    if let intent = run.inlinePresentationIntent, intent.contains(.code) {
      out[run.range].backgroundColor = Theme.soft
      out[run.range].font = .system(.subheadline, design: .monospaced)
    }
  }
  return out
}

struct MDBlockView: View, Equatable {
  let block: MDBlock

  var body: some View {
    switch block {
    case .paragraph(let a): Text(styled(a)).frame(maxWidth: .infinity, alignment: .leading)
    case .heading(let level, let a):
      Text(styled(a)).font(level <= 1 ? .title3.weight(.bold) : level == 2 ? .headline : .body.weight(.semibold))
        .padding(.top, 6).frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityAddTraits(.isHeader)
    case .list(let items):
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(item.marker).foregroundStyle(Theme.text3).frame(minWidth: 14, alignment: .trailing)
            Text(styled(item.text)).frame(maxWidth: .infinity, alignment: .leading)
          }
          .padding(.leading, CGFloat(item.depth) * 18)
          .accessibilityElement(children: .combine)
        }
      }
    case .code(let language, let text): CodeView(language: language, code: text)
    case .quote(let inner):
      // Set in instead of a bar at the side.
      VStack(alignment: .leading, spacing: 8) { ForEach(Array(inner.enumerated()), id: \.offset) { _, b in MDBlockView(block: b) } }
        .foregroundStyle(Theme.text2).padding(.leading, 18)
    case .table(let t): TableView(table: t)
    case .rule: Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4)
    case .picture(let path, let label): PictureView(path: path, label: label)
    }
  }
}

struct CodeView: View {
  let language: String?
  let code: String
  @Environment(\.showCode) private var show

  var body: some View {
    ScrollView(.horizontal) {
      Text(code).font(Letters.code).fixedSize().padding(12)
    }
    .scrollIndicators(.hidden).fadesAhead()
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Theme.soft, in: .rect(cornerRadius: Radius.code))
    .onTapGesture { show?(CodeOf(title: "코드", text: code)) }
    .contextMenu { Button("코드 복사", systemImage: "doc.on.doc") { UIPasteboard.general.string = code } }
    .accessibilityAddTraits(show == nil ? [] : .isButton)
    .accessibilityLabel("코드. \(code)")
  }
}

struct TableView: View {
  let table: MDTable

  private func side(_ i: Int) -> HorizontalAlignment {
    guard i < table.aligns.count else { return .leading }
    return switch table.aligns[i] { case .leading: .leading; case .center: .center; case .trailing: .trailing }
  }

  var body: some View {
    ScrollView(.horizontal) {
      Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 20, verticalSpacing: 8) {
        GridRow {
          ForEach(Array(table.header.enumerated()), id: \.offset) { i, cell in Text(styled(cell)).fontWeight(.semibold).gridColumnAlignment(side(i)) }
        }
        ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
          Rectangle().fill(Theme.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
          GridRow { ForEach(Array(row.enumerated()), id: \.offset) { _, cell in Text(styled(cell)).frame(maxWidth: 260, alignment: .leading).fixedSize(horizontal: true, vertical: false) } }
        }
      }
      .font(Letters.label)
      .padding(.vertical, 4)
    }
    .scrollIndicators(.hidden).fadesAhead()
  }
}
