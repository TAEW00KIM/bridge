import ActivityKit
import Foundation

/// What the lock screen and the island show of Bridge: how many sessions work and how many wait for the user. No
/// title, no command and no number of a session is in it. The server sends the same three values
/// (잠금 화면의 content-state): change both together.
struct BridgeWork: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    var running: Int
    var waiting: Int
    /// When the one that works longest began, in seconds since 1970: a number, so that the server and the phone mean the same.
    var since: Double?

    var start: Date? { since.map { Date(timeIntervalSince1970: $0) } }
    var isOver: Bool { running == 0 && waiting == 0 }
    /// What waits for the user comes first: only that needs them.
    var said: String {
      if waiting > 0 { return running > 0 ? "\(waiting)개가 내 답을 기다림, \(running)개 도는 중" : "\(waiting)개가 내 답을 기다림" }
      return running > 0 ? "\(running)개 도는 중" : "모두 끝났습니다"
    }
  }
}
