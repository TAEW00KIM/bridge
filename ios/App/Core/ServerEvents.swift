import Foundation

/// Lines of an event stream, put together from the pieces the network delivers.
struct EventParser: Sendable {
  private var line = Data()
  private var data: [String] = []

  /// The data of every event that is complete with this piece. The server names the type inside the data as well.
  mutating func feed(_ chunk: Data) -> [String] {
    var out: [String] = []
    var rest = chunk[...]
    while let nl = rest.firstIndex(of: 0x0A) {
      line.append(rest[rest.startIndex..<nl])
      rest = rest[rest.index(after: nl)...]
      if line.last == 0x0D { line.removeLast() }
      if line.isEmpty {
        if !data.isEmpty { out.append(data.joined(separator: "\n")) }
        data = []
      } else if line.starts(with: Data("data:".utf8)) {
        let text = String(decoding: line.dropFirst(5), as: UTF8.self)
        data.append(text.hasPrefix(" ") ? String(text.dropFirst()) : text)
      }
      line.removeAll(keepingCapacity: true)
    }
    line.append(rest)
    return out
  }
}

enum SessionEvent: Sendable {
  case turnStarted(Turn)
  case turnDone(Turn)
  case delta(turnID: String, text: String, end: Int?)
  case tool(turnID: String, ToolEvent)
  case asked(Ask)
  case settled(askID: String)
  case running(Bool)
  case cut(Cut?)
  /// Queue, title and the like have changed: read the session again.
  case changed

  private struct Raw: Decodable {
    let type: String
    let turn: Turn?
    let turnId: String?
    let text: String?
    let end: Int?
    let tool: ToolEvent?
    let request: Ask?
    let requestId: String?
    let running: Bool?
    let interruption: Cut?
  }

  static func decode(_ json: String) -> SessionEvent? {
    guard let raw = try? JSONDecoder().decode(Raw.self, from: Data(json.utf8)) else { return nil }
    switch raw.type {
    case "turn_start": return raw.turn.map(SessionEvent.turnStarted)
    case "turn_done": return raw.turn.map(SessionEvent.turnDone)
    case "delta": return raw.turnId.map { .delta(turnID: $0, text: raw.text ?? "", end: raw.end) }
    case "tool":
      guard let id = raw.turnId, let tool = raw.tool else { return nil }
      return .tool(turnID: id, tool)
    case "permission_request": return raw.request.map(SessionEvent.asked)
    case "permission_resolved": return raw.requestId.map { .settled(askID: $0) }
    case "interruption": return .cut(raw.interruption)
    case "run_state": return .running(raw.running ?? false)
    case "thread_updated", "session_link", "surface_upsert", "surface_removed": return .changed
    default: return nil
    }
  }
}
