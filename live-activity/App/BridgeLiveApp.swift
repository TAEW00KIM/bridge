import ActivityKit
import AppKit
import Foundation

struct HealthResponse: Decodable {
    let ok: Bool
    let activeRuns: Int?
    let activeThreadIds: [String]?
    let waitingApprovalIds: [String]?
    let compactingThreadIds: [String]?
}

struct CompactingDTO: Decodable {
    let reason: String?
    let startedAt: String?
}

struct LiveToolDTO: Decodable {
    let name: String
    let summary: String?
}

struct SubagentDTO: Decodable {
    let status: String?
}

struct QueuedItemDTO: Decodable {
    let id: String?
}

struct ThreadItem: Decodable {
    let id: String
    let project_id: String?
    let title: String?
    let primary_provider: String?
    let runStartedAt: String?
    let compacting: CompactingDTO?
    let liveTool: LiveToolDTO?
    let subagents: [SubagentDTO]?
    let queued: [QueuedItemDTO]?
}

struct ThreadsResponse: Decodable {
    let threads: [ThreadItem]
}

struct ProjectItem: Decodable {
    let id: String
    let name: String?
}

struct ProjectsResponse: Decodable {
    let projects: [ProjectItem]
}

struct PermissionOptionDTO: Decodable {
    let optionId: String
    let label: String
    let kind: String
}

struct PermissionItemDTO: Decodable {
    let id: String
    let threadId: String
    let toolName: String
    let title: String
    let options: [PermissionOptionDTO]
}

struct ThreadDetailResponse: Decodable {
    let pendingPermissions: [PermissionItemDTO]?
}

struct LimitWindowDTO: Decodable {
    let remainingPct: Double
    let resetsAt: String?
}

struct ProviderLimitsDTO: Decodable {
    let status: String
    let fiveHour: LimitWindowDTO?
    let weekly: LimitWindowDTO?
}

struct UsageLimitsResponse: Decodable {
    let claude: ProviderLimitsDTO?
    let agy: ProviderLimitsDTO?
}

@MainActor
final class BridgeLiveController {
    private var activity: Activity<BridgeActivityAttributes>?
    private var activityCreatedAt: Date? = nil
    private var sseTask: Task<Void, Never>?
    private var pollTask: Task<Void, Never>?
    private var statsTask: Task<Void, Never>?
    private var usageTask: Task<Void, Never>?
    private var syncDebounceTask: Task<Void, Never>?

    private let statsMonitor = SystemStatsMonitor()
    private var runStartDate: Date? = nil
    private var sessionStartDates: [String: Date] = [:]
    private var projectNameById: [String: String] = [:]
    private var lastProjectsFetch: Date = .distantPast
    private var lastPushedState: BridgeActivityAttributes.ContentState? = nil
    private var lastPushDate: Date = .distantPast
    private var activeRuns: Int = 0
    private var waitingApprovals: Int = 0
    private var compactingCount: Int = 0
    private var primaryThreadId: String = ""
    private var primaryTitle: String = "Bridge"
    private var bridgeStatusText: String = "대기 중"
    private var provider: String = "claude"
    private var sessions: [BridgeSessionSnapshot] = []
    private var pendingApproval: BridgePendingApproval? = nil
    private var currentStats: SystemStatsSnapshot = SystemStatsSnapshot()
    private var currentUsage: UsageLimitsSnapshot = UsageLimitsSnapshot()

    private let logPath: String
    private let serverBase: String
    private let session: URLSession
    /// Rotate before macOS ActivityKit's 8-hour automatic end ceiling.
    private let maxActivityLifetimeSeconds: TimeInterval = 7 * 3600 + 30 * 60

    init() {
        let logDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Bridge", isDirectory: true)
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        self.logPath = logDir.appendingPathComponent("live-activity.log").path

        let port = ProcessInfo.processInfo.environment["PORT"] ?? "4173"
        self.serverBase = "http://127.0.0.1:\(port)"

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
    }

    func start() {
        let info = ActivityAuthorizationInfo()
        log("START enabled=\(info.areActivitiesEnabled) server=\(serverBase)")
        Task {
            // Short delay so the initial CPU tick delta is meaningful on startup
            try? await Task.sleep(for: .milliseconds(250))
            self.currentStats = statsMonitor.sample()
            await deduplicateExistingActivities()
            await syncUsageLimits()
            await syncFromBridge(trigger: "startup")
            startSSE()
            startSafetyPoll()
            startStatsPoll()
            startUsagePoll()
        }
    }

    func shutdown() async {
        sseTask?.cancel()
        pollTask?.cancel()
        statsTask?.cancel()
        usageTask?.cancel()
        syncDebounceTask?.cancel()
        await endAllActivities()
        log("SHUTDOWN complete")
    }

    func log(_ message: String) {
        let ts = ISO8601DateFormatter().string(from: Date())
        let line = "[\(ts)] \(message)\n"
        guard let data = line.data(using: .utf8) else { return }
        let url = URL(fileURLWithPath: logPath)
        if let attrs = try? FileManager.default.attributesOfItem(atPath: logPath),
           let size = attrs[.size] as? NSNumber, size.intValue > 1_000_000 {
            try? data.write(to: url)
            return
        }
        if FileManager.default.fileExists(atPath: logPath),
           let handle = try? FileHandle(forWritingTo: url) {
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
            try? handle.close()
        } else {
            try? data.write(to: url)
        }
    }

    private func deduplicateExistingActivities() async {
        let existing = Activity<BridgeActivityAttributes>.activities
        for stale in existing {
            await stale.end(nil, dismissalPolicy: .immediate)
            log("STARTUP_CLEARED_OLD id=\(stale.id)")
        }
        self.activity = nil
        self.activityCreatedAt = nil
        self.lastPushedState = nil
    }

    private func makeState() -> BridgeActivityAttributes.ContentState {
        BridgeActivityAttributes.ContentState(
            activeRuns: activeRuns,
            waitingApprovals: waitingApprovals,
            compactingCount: compactingCount,
            primaryThreadId: primaryThreadId,
            primaryTitle: primaryTitle,
            statusText: bridgeStatusText,
            provider: provider,
            startedAt: runStartDate ?? Date(),
            sessions: sessions,
            pendingApproval: pendingApproval,
            stats: currentStats,
            usage: currentUsage,
            updatedAt: Date()
        )
    }

    private func needsRotation() -> Bool {
        guard let createdAt = activityCreatedAt else { return false }
        return Date().timeIntervalSince(createdAt) >= maxActivityLifetimeSeconds
    }

    private var ensuring = false
    private var ensurePending: (reason: String, force: Bool)? = nil

    /// Serialized: stats and sync polls can call this at the same moment, and the awaits inside
    /// (end, retry sleep) let a second call run mid-rotation. On 12/17 both rotated the same activity
    /// and each requested a new one, leaving an orphan pill that never updated.
    private func ensureSingleActivity(reason: String, forceUpdate: Bool = false) async {
        if ensuring {
            ensurePending = (reason, (ensurePending?.force ?? false) || forceUpdate)
            return
        }
        ensuring = true
        defer { ensuring = false }
        await ensureSingleActivityLocked(reason: reason, forceUpdate: forceUpdate)
        while let next = ensurePending {
            ensurePending = nil
            await ensureSingleActivityLocked(reason: next.reason, forceUpdate: next.force)
        }
    }

    private func ensureSingleActivityLocked(reason: String, forceUpdate: Bool = false) async {
        if let existing = activity {
            if existing.activityState == .active {
                if needsRotation() {
                    log("ACTIVITY_ROTATE id=\(existing.id) reason=\(reason)")
                    await existing.end(nil, dismissalPolicy: .immediate)
                    self.activity = nil
                    self.activityCreatedAt = nil
                    self.lastPushedState = nil
                } else {
                    await updateActivity(reason: reason, force: forceUpdate)
                    return
                }
            } else {
                // Stale or ended by the system: end it for sure so it cannot linger next to the new one.
                await existing.end(nil, dismissalPolicy: .immediate)
                self.activity = nil
                self.activityCreatedAt = nil
                self.lastPushedState = nil
            }
        }

        let state = makeState()
        let attrs = BridgeActivityAttributes(instanceName: "Bridge")
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(60 * 30))
        do {
            let act = try Activity<BridgeActivityAttributes>.request(
                attributes: attrs,
                content: content,
                pushType: nil
            )
            self.activity = act
            self.activityCreatedAt = Date()
            self.lastPushedState = state
            self.lastPushDate = Date()
            log("ACTIVITY_START id=\(act.id) reason=\(reason) runs=\(activeRuns) approvals=\(waitingApprovals) cpu=\(currentStats.cpuPercent)% ram=\(currentStats.ramPercent)%")
            // Only one pill may exist: end anything else this app still owns.
            for other in Activity<BridgeActivityAttributes>.activities where other.id != act.id {
                await other.end(nil, dismissalPolicy: .immediate)
                log("ORPHAN_ENDED id=\(other.id)")
            }
        } catch {
            log("ACTIVITY_START_ERR reason=\(reason) error=\(String(reflecting: error))")
            if !reason.hasSuffix(":retry") {
                try? await Task.sleep(for: .milliseconds(700))
                if self.activity == nil {
                    await ensureSingleActivityLocked(reason: "\(reason):retry", forceUpdate: forceUpdate)
                }
            }
        }
    }

    private func shouldPushUpdate(next: BridgeActivityAttributes.ContentState, force: Bool) -> Bool {
        if force { return true }
        guard let prev = lastPushedState else { return true }

        // Bridge session or usage changes always push immediately
        if prev.activeRuns != next.activeRuns ||
            prev.waitingApprovals != next.waitingApprovals ||
            prev.compactingCount != next.compactingCount ||
            prev.primaryThreadId != next.primaryThreadId ||
            prev.primaryTitle != next.primaryTitle ||
            prev.statusText != next.statusText ||
            prev.provider != next.provider ||
            prev.sessions != next.sessions ||
            prev.pendingApproval != next.pendingApproval ||
            prev.usage != next.usage {
            return true
        }

        // System stats changes: push when delta is noticeable or every 15s heartbeat
        let cpuDelta = abs(next.stats.cpuPercent - prev.stats.cpuPercent)
        let ramDelta = abs(next.stats.ramPercent - prev.stats.ramPercent)
        let diskDelta = abs(next.stats.diskPercent - prev.stats.diskPercent)
        let pressureChanged = next.stats.ramPressure != prev.stats.ramPressure
        if cpuDelta >= 3 || ramDelta >= 2 || diskDelta >= 1 || pressureChanged {
            return true
        }
        if Date().timeIntervalSince(lastPushDate) >= 15 && next.stats != prev.stats {
            return true
        }
        return false
    }

    private func updateActivity(reason: String, force: Bool = false) async {
        guard let act = activity else { return }
        let state = makeState()
        guard shouldPushUpdate(next: state, force: force) else { return }

        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(60 * 30))
        await act.update(content)
        self.lastPushedState = state
        self.lastPushDate = Date()
        if !reason.hasPrefix("stats") {
            log("ACTIVITY_UPDATE id=\(act.id) reason=\(reason) runs=\(activeRuns) approvals=\(waitingApprovals) cpu=\(currentStats.cpuPercent)% ram=\(currentStats.ramPercent)%")
        }
    }

    func endAllActivities() async {
        for item in Activity<BridgeActivityAttributes>.activities {
            await item.end(nil, dismissalPolicy: .immediate)
            log("ACTIVITY_END id=\(item.id)")
        }
        self.activity = nil
        self.activityCreatedAt = nil
        self.lastPushedState = nil
        self.runStartDate = nil
        self.sessionStartDates.removeAll()
    }

    func syncUsageLimits() async {
        async let codexTask: ProviderUsageSnapshot? = CodexUsageFetcher.fetch(session: session)
        var claudeSnap = self.currentUsage.claude
        var agySnap = self.currentUsage.agy

        if let url = URL(string: "\(serverBase)/api/usage/limits"),
           let (data, _) = try? await session.data(from: url),
           let resp = try? JSONDecoder().decode(UsageLimitsResponse.self, from: data) {
            claudeSnap = convertUsage(resp.claude)
            agySnap = convertUsage(resp.agy)
        }

        let fetchedCodex = await codexTask
        let codexSnap = fetchedCodex ?? self.currentUsage.codex

        let nextUsage = UsageLimitsSnapshot(
            claude: claudeSnap,
            agy: agySnap,
            codex: codexSnap
        )
        if nextUsage != self.currentUsage {
            self.currentUsage = nextUsage
            let cStr = claudeSnap?.weeklyUsedPct.map { "\($0)%" } ?? "-"
            let aStr = agySnap?.fiveHourUsedPct.map { "\($0)%" } ?? "-"
            let xStr = codexSnap?.fiveHourUsedPct.map { "\($0)%" } ?? (codexSnap?.weeklyUsedPct.map { "\($0)%" } ?? "-")
            log("USAGE_SYNC cld=\(cStr) agy=\(aStr) cdx=\(xStr)")
            if activity != nil {
                await ensureSingleActivity(reason: "usage")
            }
        }
    }

    private func convertUsage(_ dto: ProviderLimitsDTO?) -> ProviderUsageSnapshot? {
        guard let dto else { return nil }
        let fiveUsed = dto.fiveHour.map { clampUsedPct(remaining: $0.remainingPct) }
        let weekUsed = dto.weekly.map { clampUsedPct(remaining: $0.remainingPct) }
        return ProviderUsageSnapshot(
            status: dto.status,
            fiveHourUsedPct: fiveUsed,
            weeklyUsedPct: weekUsed,
            fiveHourResetText: formatResetDate(dto.fiveHour?.resetsAt),
            weeklyResetText: formatResetDate(dto.weekly?.resetsAt)
        )
    }

    private func clampUsedPct(remaining: Double) -> Int {
        max(0, min(100, Int((100.0 - remaining).rounded())))
    }

    private func parseISODate(_ iso: String?) -> Date? {
        guard let iso, !iso.isEmpty else { return nil }
        let f1 = ISO8601DateFormatter()
        f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f1.date(from: iso) { return d }
        let f2 = ISO8601DateFormatter()
        f2.formatOptions = [.withInternetDateTime]
        return f2.date(from: iso)
    }

    private func formatResetDate(_ iso: String?) -> String? {
        guard let date = parseISODate(iso) else { return nil }

        let df = DateFormatter()
        df.locale = Locale(identifier: "ko_KR")
        if Calendar.current.isDateInToday(date) {
            df.dateFormat = "HH:mm"
        } else {
            df.dateFormat = "M/d HH:mm"
        }
        return df.string(from: date)
    }

    private func refreshProjectsIfNeeded(requiredIds: Set<String>) async {
        let missing = requiredIds.contains { !$0.isEmpty && projectNameById[$0] == nil }
        let expired = Date().timeIntervalSince(lastProjectsFetch) > 600
        guard missing || expired || projectNameById.isEmpty else { return }
        guard let url = URL(string: "\(serverBase)/api/projects"),
              let (data, _) = try? await session.data(from: url),
              let resp = try? JSONDecoder().decode(ProjectsResponse.self, from: data) else {
            return
        }
        var map: [String: String] = [:]
        for p in resp.projects {
            if let name = p.name, !name.isEmpty {
                map[p.id] = name
            }
        }
        self.projectNameById = map
        self.lastProjectsFetch = Date()
    }

    private func formatLiveTool(_ tool: LiveToolDTO?) -> String? {
        guard let tool, !tool.name.isEmpty else { return nil }
        let name = tool.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawSummary = (tool.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if rawSummary.isEmpty || rawSummary.lowercased() == name.lowercased() {
            return name
        }
        let cleaned = rawSummary.replacingOccurrences(of: "\n", with: " ")
        if cleaned.count <= 24 {
            return "\(name): \(cleaned)"
        }
        return "\(name): \(cleaned.prefix(23))…"
    }

    func syncFromBridge(trigger: String) async {
        guard let healthURL = URL(string: "\(serverBase)/api/health") else { return }
        do {
            let (data, _) = try await session.data(from: healthURL)
            let health = try JSONDecoder().decode(HealthResponse.self, from: data)
            let activeIds = health.activeThreadIds ?? []
            let waitingIds = Set(health.waitingApprovalIds ?? [])
            let compactingIds = Set(health.compactingThreadIds ?? [])
            let runs = health.activeRuns ?? activeIds.count
            let approvals = waitingIds.count
            let compactingCnt = compactingIds.count

            var threadById: [String: ThreadItem] = [:]
            if (!activeIds.isEmpty || !waitingIds.isEmpty || !compactingIds.isEmpty),
               let threadsURL = URL(string: "\(serverBase)/api/threads"),
               let (tData, _) = try? await session.data(from: threadsURL),
               let resp = try? JSONDecoder().decode(ThreadsResponse.self, from: tData) {
                for item in resp.threads { threadById[item.id] = item }
            }

            var orderedIds: [String] = Array(waitingIds)
            for id in compactingIds where !waitingIds.contains(id) {
                orderedIds.append(id)
            }
            for id in activeIds where !waitingIds.contains(id) && !compactingIds.contains(id) {
                orderedIds.append(id)
            }

            if !orderedIds.isEmpty {
                let neededProjects = Set(orderedIds.compactMap { threadById[$0]?.project_id })
                await refreshProjectsIfNeeded(requiredIds: neededProjects)
            }

            let activeIdSet = Set(orderedIds)
            sessionStartDates = sessionStartDates.filter { activeIdSet.contains($0.key) }

            let now = Date()
            let snapshots: [BridgeSessionSnapshot] = orderedIds.prefix(8).map { id in
                let rec = threadById[id]
                let title = (rec?.title?.isEmpty == false) ? rec!.title! : "세션 \(id.prefix(6))"
                let prov = rec?.primary_provider ?? "claude"
                let isCompacting = compactingIds.contains(id) || rec?.compacting != nil
                let projName: String? = {
                    guard let pid = rec?.project_id, let name = projectNameById[pid], !name.isEmpty else {
                        return nil
                    }
                    // Skip redundant project label when title already mentions it
                    if title.localizedCaseInsensitiveContains(name) { return nil }
                    return name
                }()
                let startedAt: Date
                if let compactStart = parseISODate(rec?.compacting?.startedAt) {
                    startedAt = compactStart
                    sessionStartDates[id] = compactStart
                } else if let serverStart = parseISODate(rec?.runStartedAt) {
                    startedAt = serverStart
                    sessionStartDates[id] = serverStart
                } else if let existingStart = sessionStartDates[id] {
                    startedAt = existingStart
                } else {
                    startedAt = now
                    sessionStartDates[id] = now
                }
                let compactToolLabel: String? = {
                    guard isCompacting else { return nil }
                    switch rec?.compacting?.reason {
                    case "auto_idle": return "유휴 자동 압축 중"
                    case "auto_threshold": return "문맥 기준 자동 압축 중"
                    case "auto_cli": return "자동 문맥 압축 중"
                    case "manual": return "문맥 압축 중"
                    default: return "자동 압축 중"
                    }
                }()
                let runningSubagents = (rec?.subagents ?? []).filter { ($0.status ?? "") == "running" }.count
                let queuedCount = rec?.queued?.count ?? 0
                return BridgeSessionSnapshot(
                    id: id,
                    title: title,
                    provider: prov,
                    waitingApproval: waitingIds.contains(id),
                    compacting: isCompacting,
                    projectName: projName,
                    liveTool: compactToolLabel ?? formatLiveTool(rec?.liveTool),
                    subagentCount: runningSubagents,
                    queuedCount: queuedCount,
                    startedAt: startedAt
                )
            }

            var resolvedApproval: BridgePendingApproval? = nil
            if let firstWaitId = waitingIds.first,
               let enc = firstWaitId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
               let detailURL = URL(string: "\(serverBase)/api/threads/\(enc)"),
               let (dData, _) = try? await session.data(from: detailURL),
               let detail = try? JSONDecoder().decode(ThreadDetailResponse.self, from: dData),
               let perm = detail.pendingPermissions?.first {
                let allowOpt = perm.options.first(where: { $0.kind.contains("allow") }) ?? perm.options.first
                let denyOpt = perm.options.first(where: { $0.kind.contains("reject") || $0.kind.contains("deny") })
                let tTitle = threadById[firstWaitId]?.title ?? "Bridge"
                resolvedApproval = BridgePendingApproval(
                    threadId: firstWaitId,
                    requestId: perm.id,
                    threadTitle: tTitle,
                    toolName: perm.toolName,
                    allowOptionId: allowOpt?.optionId ?? "",
                    denyOptionId: denyOpt?.optionId ?? ""
                )
            }

            let wasActive = self.activeRuns > 0 || self.waitingApprovals > 0 || self.compactingCount > 0
            if runs > 0 || approvals > 0 || compactingCnt > 0 {
                if let earliest = snapshots.map(\.startedAt).min() {
                    self.runStartDate = earliest
                } else if self.runStartDate == nil {
                    self.runStartDate = Date()
                }
            } else {
                self.runStartDate = nil
            }

            self.activeRuns = runs
            self.waitingApprovals = approvals
            self.compactingCount = compactingCnt
            self.sessions = snapshots
            self.pendingApproval = resolvedApproval
            self.primaryThreadId = snapshots.first?.id ?? ""
            self.primaryTitle = snapshots.first?.title ?? (runs > 0 ? "활성 세션 \(runs)개" : (compactingCnt > 0 ? "자동 압축 중" : "Bridge 대기"))
            self.provider = snapshots.first?.provider ?? "claude"
            self.bridgeStatusText = approvals > 0
                ? "승인 대기 \(approvals)건"
                : (compactingCnt > 0 && runs == 0 ? "자동 압축 \(compactingCnt)건" : (runs > 0 ? "Bridge 에이전트 실행 중" : "대기 중"))

            if wasActive && runs == 0 && approvals == 0 && compactingCnt == 0 {
                await syncUsageLimits()
            }
            await ensureSingleActivity(reason: "sync:\(trigger)")
        } catch {
            // Bridge server may be stopped; keep island alive in Mac monitor mode
            self.activeRuns = 0
            self.waitingApprovals = 0
            self.compactingCount = 0
            self.sessions = []
            self.pendingApproval = nil
            self.primaryThreadId = ""
            self.primaryTitle = "Bridge 오프라인"
            self.bridgeStatusText = "대기 중"
            self.runStartDate = nil
            self.sessionStartDates.removeAll()
            await ensureSingleActivity(reason: "offline:\(trigger)")
        }
    }

    private func scheduleDebouncedSync(trigger: String) {
        syncDebounceTask?.cancel()
        syncDebounceTask = Task {
            try? await Task.sleep(for: .milliseconds(250))
            if Task.isCancelled { return }
            await self.syncFromBridge(trigger: trigger)
        }
    }

    private func startSSE() {
        sseTask?.cancel()
        sseTask = Task {
            let streamConfig = URLSessionConfiguration.ephemeral
            streamConfig.timeoutIntervalForRequest = TimeInterval(Int32.max)
            streamConfig.timeoutIntervalForResource = TimeInterval(Int32.max)
            let streamSession = URLSession(configuration: streamConfig)
            while !Task.isCancelled {
                guard let url = URL(string: "\(serverBase)/api/events") else { return }
                do {
                    let (bytes, _) = try await streamSession.bytes(from: url)
                    log("SSE_CONNECTED")
                    await syncFromBridge(trigger: "sse:connect")
                    var currentEvent = ""
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix("event:") {
                            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            if currentEvent == "run_state" || currentEvent == "compact_state" || currentEvent == "permission_request" || currentEvent == "permission_resolved" || currentEvent == "threads_changed" || currentEvent == "notify" {
                                scheduleDebouncedSync(trigger: "sse:\(currentEvent)")
                            }
                        }
                    }
                } catch {
                    if !Task.isCancelled {
                        await syncFromBridge(trigger: "sse:disconnect")
                    }
                }
                if !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(3))
                }
            }
        }
    }

    private func startSafetyPoll() {
        pollTask?.cancel()
        pollTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(45))
                if Task.isCancelled { break }
                await syncFromBridge(trigger: "poll")
            }
        }
    }

    private func startStatsPoll() {
        statsTask?.cancel()
        statsTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                if Task.isCancelled { break }
                self.currentStats = statsMonitor.sample()
                await ensureSingleActivity(reason: "stats")
            }
        }
    }

    private func startUsagePoll() {
        usageTask?.cancel()
        usageTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(120))
                if Task.isCancelled { break }
                await syncUsageLimits()
            }
        }
    }

    func openBridge(threadId: String?) {
        if let tid = threadId, !tid.isEmpty,
           let encoded = tid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
           let deepUrl = URL(string: "bridge://thread/\(encoded)"),
           NSWorkspace.shared.urlForApplication(toOpen: deepUrl) != nil {
            NSWorkspace.shared.open(deepUrl)
            return
        }
        let appPaths = [
            "/Applications/Bridge.app",
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/Bridge.app").path,
        ]
        for appPath in appPaths where FileManager.default.fileExists(atPath: appPath) {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: appPath), configuration: config)
            return
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let controller = BridgeLiveController()
    private var anchorWindow: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let bundleId = Bundle.main.bundleIdentifier {
            let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
                .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
            if !others.isEmpty {
                NSApp.terminate(nil)
                return
            }
        }
        NSApp.setActivationPolicy(.accessory)
        // Invisible 1x1 click-through window so macOS RunningBoard grants foreground state for Activity.request
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1, height: 1),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isOpaque = false
        win.backgroundColor = .clear
        win.alphaValue = 0.01
        win.ignoresMouseEvents = true
        win.hasShadow = false
        win.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
        win.orderBack(nil)
        self.anchorWindow = win

        controller.start()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let url = urls.first else { return }
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let tid = comps?.queryItems?.first(where: { $0.name == "thread" })?.value
        controller.openBridge(threadId: tid)
    }

    func applicationWillTerminate(_ notification: Notification) {
        let sem = DispatchSemaphore(value: 0)
        Task {
            await controller.shutdown()
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 2)
    }
}

@main
struct BridgeLiveMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}
