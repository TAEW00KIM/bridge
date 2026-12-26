import Foundation

/// What an agent lays into the conversation to be looked at or answered: a table, a list to tick, buttons. The Mac
/// calls it a surface (src/components/SurfaceBlock.tsx); parts and rules are the same, change both together.
struct Card: Equatable, Sendable, Identifiable {
  struct Pair: Decodable, Equatable, Sendable { let key: String?; let label: String?; let value: String; let delta: String?; let tone: String? }
  struct Check: Decodable, Equatable, Sendable, Identifiable { let id: String; let label: String; let checked: Bool?; let note: String? }
  struct Line: Decodable, Equatable, Sendable { let kind: String; let text: String }
  struct Action: Decodable, Equatable, Sendable, Identifiable { let id: String; let label: String; let style: String? }

  indirect enum Part: Equatable, Sendable {
    case text(String, tone: String?)
    case pairs([Pair])
    case numbers([Pair])
    case table(MDTable, caption: String?)
    case checks([Check])
    case callout(title: String?, String, tone: String?)
    case code(String, language: String?, caption: String?)
    case diff(file: String, summary: String?, [Line])
    case actions([Action])
    case section(title: String?, shut: Bool, [Part])
  }

  /// The name the agent gave it. Unique within its session.
  let id: String
  let turn: String?
  let title: String
  let parts: [Part]
  var checked: [String: Bool]
  var chosen: String?

  func isOn(_ check: Check) -> Bool { checked[check.id] ?? check.checked ?? false }
}

extension Card: Decodable {
  private enum Keys: String, CodingKey { case id = "surface_id", turn = "turn_id", title, status, fallback = "fallback_text", nodes = "nodes_json", state = "state_json" }
  private struct State: Decodable { struct Last: Decodable { let actionId: String }; let checked: [String: Bool]?; let lastAction: Last? }
  private struct Lenient: Decodable { let part: Part?; init(from d: Decoder) throws { part = try? Part(from: d) } }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    id = try c.decode(String.self, forKey: .id)
    turn = try c.decodeIfPresent(String.self, forKey: .turn)
    let named = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
    title = named.isEmpty ? id : named
    let nodes = (try? JSONDecoder().decode([Lenient].self, from: Data((try c.decodeIfPresent(String.self, forKey: .nodes) ?? "[]").utf8)))?.compactMap(\.part) ?? []
    let fallback = try c.decodeIfPresent(String.self, forKey: .fallback) ?? ""
    parts = nodes.isEmpty && !fallback.isEmpty ? [.text(fallback, tone: nil)] : nodes
    let state = try? JSONDecoder().decode(State.self, from: Data((try c.decodeIfPresent(String.self, forKey: .state) ?? "{}").utf8))
    checked = state?.checked ?? [:]
    chosen = state?.lastAction?.actionId
  }
}

extension Card.Part: Decodable {
  private enum Keys: String, CodingKey { case type, text, tone, items, columns, rows, caption, title, body, language, code, file, summary, lines, collapsed, children }
  private struct Lenient: Decodable { let part: Card.Part?; init(from d: Decoder) throws { part = try? Card.Part(from: d) } }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    func maybe(_ key: Keys) -> String? { (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil }
    switch try c.decode(String.self, forKey: .type) {
    case "text": self = .text(try c.decode(String.self, forKey: .text), tone: maybe(.tone))
    case "kv": self = .pairs(try c.decode([Card.Pair].self, forKey: .items))
    case "metric": self = .numbers(try c.decode([Card.Pair].self, forKey: .items))
    case "table":
      let head = try c.decode([String].self, forKey: .columns)
      let rows = try c.decode([[String]].self, forKey: .rows)
      self = .table(MDTable(header: head.map { AttributedString($0) }, rows: rows.map { row in head.indices.map { AttributedString($0 < row.count ? row[$0] : "") } }, aligns: head.map { _ in .leading }), caption: maybe(.caption))
    case "checklist": self = .checks(try c.decode([Card.Check].self, forKey: .items))
    case "callout": self = .callout(title: maybe(.title), try c.decode(String.self, forKey: .body), tone: maybe(.tone))
    case "code": self = .code(try c.decode(String.self, forKey: .code), language: maybe(.language), caption: maybe(.caption))
    case "diff": self = .diff(file: try c.decode(String.self, forKey: .file), summary: maybe(.summary), try c.decode([Card.Line].self, forKey: .lines))
    case "actions": self = .actions(try c.decode([Card.Action].self, forKey: .items))
    case "section": self = .section(title: maybe(.title), shut: ((try? c.decodeIfPresent(Bool.self, forKey: .collapsed)) ?? nil) ?? false, try c.decode([Lenient].self, forKey: .children).compactMap(\.part))
    default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown")
    }
  }
}
