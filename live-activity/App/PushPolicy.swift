import Foundation

/// Every push makes the widget extension lay out and archive all of its presentations again
/// (about 0.7 s of CPU, several seconds of wall time on a busy Mac), so pushes have to be rationed.
enum PushPolicy {
    /// Numbers and tool names move on almost every sample while sessions run; send them together at this pace.
    static let ambientInterval: TimeInterval = 15

    static func shouldPush(
        prev: BridgeActivityAttributes.ContentState?,
        next: BridgeActivityAttributes.ContentState,
        sinceLastPush: TimeInterval,
        force: Bool
    ) -> Bool {
        guard !force, let prev else { return true }
        if isUrgent(prev: prev, next: next) { return true }
        let ambientChanged = prev.stats != next.stats || prev.usage != next.usage || prev.sessions != next.sessions
        return ambientChanged && sinceLastPush >= ambientInterval
    }

    private static func isUrgent(
        prev: BridgeActivityAttributes.ContentState,
        next: BridgeActivityAttributes.ContentState
    ) -> Bool {
        prev.activeRuns != next.activeRuns ||
            prev.waitingApprovals != next.waitingApprovals ||
            prev.compactingCount != next.compactingCount ||
            prev.primaryThreadId != next.primaryThreadId ||
            prev.primaryTitle != next.primaryTitle ||
            prev.statusText != next.statusText ||
            prev.provider != next.provider ||
            prev.pendingApproval != next.pendingApproval ||
            prev.sessions.map(withoutAmbientFields) != next.sessions.map(withoutAmbientFields)
    }

    private static func withoutAmbientFields(_ session: BridgeSessionSnapshot) -> BridgeSessionSnapshot {
        var s = session
        s.liveTool = nil
        s.subagentCount = 0
        s.queuedCount = 0
        return s
    }
}
