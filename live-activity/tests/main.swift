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
expect(false, "free disk space that reads the same waits for ever", after: 600) { $0.stats.diskFreeGB = 0.4 }
expect(true, "free disk space that reads differently goes out", after: 15) { $0.stats.diskFreeGB = 0.6 }

// Nothing running: the Mac's numbers go out every two minutes, everything else as before.
func idle(_ edit: (inout State) -> Void = { _ in }) -> State {
    state { $0.activeRuns = 0; $0.sessions = []; $0.primaryThreadId = ""; edit(&$0) }
}
func expectIdle(_ want: Bool, _ name: String, after seconds: TimeInterval, _ edit: (inout State) -> Void) {
    let got = PushPolicy.shouldPush(prev: idle(), next: idle(edit), sinceLastPush: seconds, force: false)
    if got != want { failures += 1 }
    print("\(got == want ? "ok  " : "FAIL") \(name)")
}
expectIdle(false, "idle: cpu change waits past 15 s", after: 15) { $0.stats.cpuPercent = 21 }
expectIdle(false, "idle: cpu change still waits at 119 s", after: 119) { $0.stats.cpuPercent = 95 }
expectIdle(true, "idle: cpu change goes out at 120 s", after: 120) { $0.stats.cpuPercent = 21 }
expectIdle(true, "idle: usage still goes out at 15 s", after: 15) { $0.usage.claude = ProviderUsageSnapshot(status: "ok", weeklyUsedPct: 5) }
expectIdle(true, "idle: a run starting is immediate", after: 0) { $0.activeRuns = 1 }
expectIdle(true, "idle: an approval is immediate", after: 0) { $0.waitingApprovals = 1 }
expectIdle(false, "idle: nothing changed", after: 600) { _ in }
// The first numbers after a run ends are the idle ones: they wait, the end of the run itself does not.
let ended = PushPolicy.shouldPush(prev: state(), next: idle { $0.stats.cpuPercent = 3 }, sinceLastPush: 1, force: false)
if !ended { failures += 1 }
print("\(ended ? "ok  " : "FAIL") the end of a run is immediate")
let waiting = PushPolicy.shouldPush(prev: state { $0.waitingApprovals = 1 }, next: state { $0.waitingApprovals = 1; $0.stats.cpuPercent = 50 }, sinceLastPush: 15, force: false)
if !waiting { failures += 1 }
print("\(waiting ? "ok  " : "FAIL") numbers keep the 15 s pace while an approval waits")

let first = PushPolicy.shouldPush(prev: nil, next: state(), sinceLastPush: 0, force: false)
if !first { failures += 1 }
print("\(first ? "ok  " : "FAIL") first push")
exit(failures == 0 ? 0 : 1)
