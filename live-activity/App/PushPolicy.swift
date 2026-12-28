import Foundation

/// Every push makes the widget extension lay out and archive all of its presentations again
/// (about 0.7 s of CPU, several seconds of wall time on a busy Mac), so pushes have to be rationed.
enum PushPolicy {
    /// Numbers and tool names move on almost every sample while sessions run; send them together at this pace.
    static let ambientInterval: TimeInterval = 15
    /// With nothing running only the Mac's own numbers move, and the CPU figure moves on every sample: at the pace
    /// above the widget was drawn again 160 to 200 times an hour for it. Nobody is waiting on those figures.
    static let idleStatsInterval: TimeInterval = 120

    static func shouldPush(
        prev: BridgeActivityAttributes.ContentState?,
        next: BridgeActivityAttributes.ContentState,
        sinceLastPush: TimeInterval,
        force: Bool
    ) -> Bool {
        guard !force, let prev else { return true }
        if isUrgent(prev: prev, next: next) { return true }
        if (prev.usage != next.usage || prev.sessions != next.sessions) && sinceLastPush >= ambientInterval { return true }
        let statsInterval = isIdle(next) ? idleStatsInterval : ambientInterval
        return shown(prev.stats) != shown(next.stats) && sinceLastPush >= statsInterval
    }

    private static func isIdle(_ state: BridgeActivityAttributes.ContentState) -> Bool {
        state.activeRuns == 0 && state.waitingApprovals == 0 && state.compactingCount == 0
    }

    /// The numbers as the widget writes them: free disk space is sampled to 0.1 GB but shown in whole GB below 1 TB.
    private static func shown(_ stats: SystemStatsSnapshot) -> SystemStatsSnapshot {
        var s = stats
        s.diskFreeGB = stats.diskFreeGB >= 1000 ? (stats.diskFreeGB / 100).rounded() * 100 : stats.diskFreeGB.rounded()
        return s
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
