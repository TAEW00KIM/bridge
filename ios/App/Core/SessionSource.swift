import Foundation

enum BridgeError: Error, Equatable, Sendable {
  /// No answer: the Mac sleeps, Tailscale is off, no network.
  case unreachable
  case unregistered
  case refused(String)
  case server(Int, String)
  /// Copies of a project hold work that is nowhere else: only what is asked for once more goes on.
  case dirty(String)

  var text: String {
    switch self {
    case .unreachable: "맥에 연결하지 못했습니다."
    case .unregistered: "이 iPhone을 맥에 등록해야 합니다."
    case .refused(let m), .server(_, let m), .dirty(let m): m
    }
  }
}

/// What the user did with a card.
struct CardAct: Encodable, Equatable, Sendable {
  let type: String
  var itemId: String?
  var checked: Bool?
  var actionId: String?
}

enum BusyMode: String, Decodable, Sendable { case steer, queue, interrupt }

/// What an open conversation needs of the Mac. Leave for an agent to go on is not among it (OwnerCheck.swift).
protocol SessionSource: Sendable {
  func session(_ id: String) async throws -> SessionDetail
  func older(_ id: String, before turn: String) async throws -> TurnPage
  func rest(of turn: String, in id: String) async throws -> TurnRest
  func events(of thread: String?) -> AsyncThrowingStream<[String], Error>
  func upload(name: String, _ bytes: Data) async throws -> UploadedFile
  func busyMode() async throws -> BusyMode
  func send(_ text: String, attachments: [String], id: String, to thread: String, mode: BusyMode) async throws -> SendResult
  func stop(_ thread: String) async throws
  func goOn(_ thread: String) async throws
  func leaveCut(_ thread: String) async throws
  func act(on card: String, of thread: String, _ what: CardAct) async throws
  func rewind(_ thread: String, to turn: String) async throws -> Rewound
  func undoRewind(_ thread: String, _ token: String) async throws
  func dropQueued(_ message: String, of thread: String) async throws
  func sendQueued(_ message: String, of thread: String) async throws
}
