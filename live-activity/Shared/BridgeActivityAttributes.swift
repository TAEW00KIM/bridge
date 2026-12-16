import ActivityKit
import Foundation

public struct BridgeSessionSnapshot: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var provider: String
    public var waitingApproval: Bool
    public var compacting: Bool
    public var projectName: String?
    public var liveTool: String?
    public var subagentCount: Int
    public var queuedCount: Int
    public var startedAt: Date

    public init(
        id: String,
        title: String,
        provider: String,
        waitingApproval: Bool = false,
        compacting: Bool = false,
        projectName: String? = nil,
        liveTool: String? = nil,
        subagentCount: Int = 0,
        queuedCount: Int = 0,
        startedAt: Date = Date()
    ) {
        self.id = id
        self.title = title
        self.provider = provider
        self.waitingApproval = waitingApproval
        self.compacting = compacting
        self.projectName = projectName
        self.liveTool = liveTool
        self.subagentCount = subagentCount
        self.queuedCount = queuedCount
        self.startedAt = startedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, provider, waitingApproval, compacting
        case projectName, liveTool, subagentCount, queuedCount, startedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? "Bridge"
        self.provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? "claude"
        self.waitingApproval = try c.decodeIfPresent(Bool.self, forKey: .waitingApproval) ?? false
        self.compacting = try c.decodeIfPresent(Bool.self, forKey: .compacting) ?? false
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName)
        self.liveTool = try c.decodeIfPresent(String.self, forKey: .liveTool)
        self.subagentCount = try c.decodeIfPresent(Int.self, forKey: .subagentCount) ?? 0
        self.queuedCount = try c.decodeIfPresent(Int.self, forKey: .queuedCount) ?? 0
        self.startedAt = try c.decodeIfPresent(Date.self, forKey: .startedAt) ?? Date()
    }
}

public struct BridgePendingApproval: Codable, Hashable, Sendable {
    public var threadId: String
    public var requestId: String
    public var threadTitle: String
    public var toolName: String
    public var allowOptionId: String
    public var denyOptionId: String

    public init(
        threadId: String,
        requestId: String,
        threadTitle: String,
        toolName: String,
        allowOptionId: String,
        denyOptionId: String
    ) {
        self.threadId = threadId
        self.requestId = requestId
        self.threadTitle = threadTitle
        self.toolName = toolName
        self.allowOptionId = allowOptionId
        self.denyOptionId = denyOptionId
    }
}

public struct SystemStatsSnapshot: Codable, Hashable, Sendable {
    public var cpuPercent: Int
    public var ramPercent: Int
    public var ramUsedGB: Double
    public var ramTotalGB: Double
    /// 0 = normal, 1 = warning, 2 = critical
    public var ramPressure: Int
    public var diskPercent: Int
    public var diskFreeGB: Double
    public var diskTotalGB: Double

    public init(
        cpuPercent: Int = 0,
        ramPercent: Int = 0,
        ramUsedGB: Double = 0,
        ramTotalGB: Double = 0,
        ramPressure: Int = 0,
        diskPercent: Int = 0,
        diskFreeGB: Double = 0,
        diskTotalGB: Double = 0
    ) {
        self.cpuPercent = cpuPercent
        self.ramPercent = ramPercent
        self.ramUsedGB = ramUsedGB
        self.ramTotalGB = ramTotalGB
        self.ramPressure = ramPressure
        self.diskPercent = diskPercent
        self.diskFreeGB = diskFreeGB
        self.diskTotalGB = diskTotalGB
    }
}

public struct ProviderUsageSnapshot: Codable, Hashable, Sendable {
    public var status: String
    /// Used percentage (0..100), nil when unavailable
    public var fiveHourUsedPct: Int?
    public var weeklyUsedPct: Int?
    public var fiveHourResetText: String?
    public var weeklyResetText: String?

    public init(
        status: String = "unavailable",
        fiveHourUsedPct: Int? = nil,
        weeklyUsedPct: Int? = nil,
        fiveHourResetText: String? = nil,
        weeklyResetText: String? = nil
    ) {
        self.status = status
        self.fiveHourUsedPct = fiveHourUsedPct
        self.weeklyUsedPct = weeklyUsedPct
        self.fiveHourResetText = fiveHourResetText
        self.weeklyResetText = weeklyResetText
    }
}

public struct UsageLimitsSnapshot: Codable, Hashable, Sendable {
    public var claude: ProviderUsageSnapshot?
    public var agy: ProviderUsageSnapshot?
    public var codex: ProviderUsageSnapshot?

    public init(
        claude: ProviderUsageSnapshot? = nil,
        agy: ProviderUsageSnapshot? = nil,
        codex: ProviderUsageSnapshot? = nil
    ) {
        self.claude = claude
        self.agy = agy
        self.codex = codex
    }

    public var hasAnyData: Bool {
        (claude?.fiveHourUsedPct != nil || claude?.weeklyUsedPct != nil)
            || (agy?.fiveHourUsedPct != nil || agy?.weeklyUsedPct != nil)
            || (codex?.fiveHourUsedPct != nil || codex?.weeklyUsedPct != nil)
    }
}

public struct BridgeActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var activeRuns: Int
        public var waitingApprovals: Int
        public var compactingCount: Int
        public var primaryThreadId: String
        public var primaryTitle: String
        public var statusText: String
        public var provider: String
        public var startedAt: Date
        public var sessions: [BridgeSessionSnapshot]
        public var pendingApproval: BridgePendingApproval?
        public var stats: SystemStatsSnapshot
        public var usage: UsageLimitsSnapshot
        public var updatedAt: Date

        public init(
            activeRuns: Int,
            waitingApprovals: Int,
            compactingCount: Int = 0,
            primaryThreadId: String,
            primaryTitle: String,
            statusText: String,
            provider: String,
            startedAt: Date = Date(),
            sessions: [BridgeSessionSnapshot] = [],
            pendingApproval: BridgePendingApproval? = nil,
            stats: SystemStatsSnapshot = SystemStatsSnapshot(),
            usage: UsageLimitsSnapshot = UsageLimitsSnapshot(),
            updatedAt: Date = Date()
        ) {
            self.activeRuns = activeRuns
            self.waitingApprovals = waitingApprovals
            self.compactingCount = compactingCount
            self.primaryThreadId = primaryThreadId
            self.primaryTitle = primaryTitle
            self.statusText = statusText
            self.provider = provider
            self.startedAt = startedAt
            self.sessions = sessions
            self.pendingApproval = pendingApproval
            self.stats = stats
            self.usage = usage
            self.updatedAt = updatedAt
        }

        private enum CodingKeys: String, CodingKey {
            case activeRuns, waitingApprovals, compactingCount, primaryThreadId, primaryTitle
            case statusText, provider, startedAt, sessions, pendingApproval
            case stats, usage, updatedAt
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            self.activeRuns = try c.decodeIfPresent(Int.self, forKey: .activeRuns) ?? 0
            self.waitingApprovals = try c.decodeIfPresent(Int.self, forKey: .waitingApprovals) ?? 0
            self.compactingCount = try c.decodeIfPresent(Int.self, forKey: .compactingCount) ?? 0
            self.primaryThreadId = try c.decodeIfPresent(String.self, forKey: .primaryThreadId) ?? ""
            self.primaryTitle = try c.decodeIfPresent(String.self, forKey: .primaryTitle) ?? "Bridge"
            self.statusText = try c.decodeIfPresent(String.self, forKey: .statusText) ?? "대기 중"
            self.provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? "claude"
            self.startedAt = try c.decodeIfPresent(Date.self, forKey: .startedAt) ?? Date()
            self.sessions = try c.decodeIfPresent([BridgeSessionSnapshot].self, forKey: .sessions) ?? []
            self.pendingApproval = try c.decodeIfPresent(BridgePendingApproval.self, forKey: .pendingApproval)
            self.stats = try c.decodeIfPresent(SystemStatsSnapshot.self, forKey: .stats) ?? SystemStatsSnapshot()
            self.usage = try c.decodeIfPresent(UsageLimitsSnapshot.self, forKey: .usage) ?? UsageLimitsSnapshot()
            self.updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt) ?? Date()
        }
    }

    public var instanceName: String

    public init(instanceName: String = "Bridge") {
        self.instanceName = instanceName
    }
}
