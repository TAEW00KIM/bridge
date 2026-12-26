// Run: swiftc Shared/BridgeActivityAttributes.swift App/PushPolicy.swift tests/main.swift -o /tmp/push-policy-test && /tmp/push-policy-test
import Foundation

typealias State = BridgeActivityAttributes.ContentState
let t0 = Date(timeIntervalSince1970: 1_000_000)

func state(_ edit: (inout State) -> Void = { _ in }) -> State {
    var s = State(
        activeRuns: 1, waitingApprovals: 0, primaryThreadId: "a", primaryTitle: "A",
        statusText: "run", provider: "claude", startedAt: t0,
        sessions: [BridgeSessionSnapshot(id: "a", title: "A", provider: "claude", liveTool: "Read", startedAt: t0)],
        stats: SystemStatsSnapshot(cpuPercent: 20, ramPercent: 80), updatedAt: t0
    )
    edit(&s)
    return s
}

var failures = 0
func expect(_ want: Bool, _ name: String, after seconds: TimeInterval, force: Bool = false, _ edit: (inout State) -> Void) {
    let got = PushPolicy.shouldPush(prev: state(), next: state(edit), sinceLastPush: seconds, force: force)
    if got != want { failures += 1 }
    print("\(got == want ? "ok  " : "FAIL") \(name)")
}

expect(false, "cpu jump waits", after: 5) { $0.stats.cpuPercent = 95 }
expect(true, "cpu change goes out at 15 s", after: 15) { $0.stats.cpuPercent = 21 }
expect(false, "tool name waits", after: 5) { $0.sessions[0].liveTool = "Bash" }
expect(true, "tool name goes out at 15 s", after: 15) { $0.sessions[0].liveTool = "Bash" }
expect(false, "usage waits", after: 5) { $0.usage.claude = ProviderUsageSnapshot(status: "ok", weeklyUsedPct: 5) }
expect(true, "usage goes out at 15 s", after: 15) { $0.usage.claude = ProviderUsageSnapshot(status: "ok", weeklyUsedPct: 5) }
expect(false, "only the timestamp changed", after: 600) { $0.updatedAt = t0.addingTimeInterval(600) }
expect(true, "run count is immediate", after: 0) { $0.activeRuns = 2 }
expect(true, "approval is immediate", after: 0) { $0.waitingApprovals = 1 }
expect(true, "compaction is immediate", after: 0) { $0.compactingCount = 1 }
expect(true, "session waiting flag is immediate", after: 0) { $0.sessions[0].waitingApproval = true }
expect(true, "session list is immediate", after: 0) { $0.sessions = [] }
expect(true, "forced is immediate", after: 0, force: true) { _ in }
let first = PushPolicy.shouldPush(prev: nil, next: state(), sinceLastPush: 0, force: false)
if !first { failures += 1 }
print("\(first ? "ok  " : "FAIL") first push")
exit(failures == 0 ? 0 : 1)
