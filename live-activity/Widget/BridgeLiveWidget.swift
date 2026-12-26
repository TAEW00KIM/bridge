import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct BridgeLiveWidgetBundle: WidgetBundle {
    var body: some Widget {
        BridgeLiveActivityWidget()
    }
}

struct BridgeLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: BridgeActivityAttributes.self) { context in
            BannerContentView(state: context.state)
                .widgetURL(deepLinkURL(for: context.state))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 7) {
                        Image(systemName: iconName(for: context.state))
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(statusAccent(for: context.state))
                        Text(context.state.activeRuns > 0 || context.state.waitingApprovals > 0 || context.state.compactingCount > 0 ? "Bridge" : "Mac 모니터")
                            .font(.system(size: 16, weight: .bold))
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    HStack(spacing: 8) {
                        if context.state.activeRuns > 0 || context.state.compactingCount > 0 {
                            Text(context.state.startedAt, style: .timer)
                                .font(.system(size: 13.5, weight: .medium).monospacedDigit())
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.trailing)
                                .frame(width: 48, alignment: .trailing)
                        }
                        StatusPill(state: context.state)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    ExpandedBodyView(state: context.state)
                        .frame(minWidth: 400, idealWidth: 430, maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                CompactLeadingView(state: context.state)
                    .padding(.leading, 2)
            } compactTrailing: {
                CompactTrailingView(state: context.state)
                    .padding(.trailing, 2)
            } minimal: {
                if context.state.waitingApprovals > 0 {
                    Text("!")
                        .font(.system(size: 12, weight: .bold).monospacedDigit())
                        .foregroundStyle(.orange)
                } else if context.state.compactingCount > 0 && context.state.activeRuns == 0 {
                    Image(systemName: "arrow.trianglehead.2.clockwise")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.secondary)
                } else if context.state.activeRuns > 0 {
                    Text("\(context.state.activeRuns)")
                        .font(.system(size: 12, weight: .bold).monospacedDigit())
                        .foregroundStyle(statusAccent(for: context.state))
                } else {
                    Text("\(context.state.stats.cpuPercent)")
                        .font(.system(size: 12, weight: .bold).monospacedDigit())
                        .foregroundStyle(cpuColor(context.state.stats.cpuPercent))
                }
            }
            .contentMargins(.all, 14, for: .expanded)
            .keylineTint(statusAccent(for: context.state))
            .widgetURL(deepLinkURL(for: context.state))
        }
    }
}

private struct CompactLeadingView: View {
    let state: BridgeActivityAttributes.ContentState

    var body: some View {
        if state.waitingApprovals > 0 {
            Image(systemName: iconName(for: state))
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(statusAccent(for: state))
        } else if state.compactingCount > 0 && state.activeRuns == 0 {
            HStack(spacing: 4) {
                Image(systemName: iconName(for: state))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(.secondary)
                Text(state.compactingCount > 1 ? "압축 \(state.compactingCount)" : "압축 중")
                    .font(.system(size: 12.5, weight: .bold).monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
        } else if state.activeRuns == 1 && state.compactingCount == 0 {
            HStack(spacing: 4) {
                ProviderIconView(
                    provider: state.provider,
                    size: 15,
                    boxWidth: 16,
                    tint: providerColor(state.provider)
                )
                Text(state.startedAt, style: .timer)
                    .font(.system(size: 12.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)
                    .frame(width: 38, alignment: .leading)
            }
            .fixedSize(horizontal: true, vertical: false)
        } else if state.activeRuns >= 1 {
            HStack(spacing: 4) {
                Image(systemName: iconName(for: state))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(statusAccent(for: state))
                Text(state.compactingCount > 0 ? "\(state.activeRuns) 실행, 압축 \(state.compactingCount)" : "\(state.activeRuns) 실행")
                    .font(.system(size: state.compactingCount > 0 ? 12 : 12.5, weight: .bold).monospacedDigit())
                    .foregroundStyle(statusAccent(for: state))
                    .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
        } else {
            Image(systemName: iconName(for: state))
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(statusAccent(for: state))
        }
    }
}

private struct CompactTrailingView: View {
    let state: BridgeActivityAttributes.ContentState

    var body: some View {
        if state.waitingApprovals > 0 {
            Text("승인 \(state.waitingApprovals)")
                .font(.system(size: 13, weight: .bold).monospacedDigit())
                .foregroundStyle(.orange)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        } else if state.activeRuns > 0 || state.compactingCount > 0 {
            HStack(spacing: 6) {
                CompactDivider()
                CompactSystemPair(stats: state.stats, showDisk: false)
            }
            .fixedSize(horizontal: true, vertical: false)
        } else {
            CompactSystemPair(stats: state.stats, showDisk: true)
                .fixedSize(horizontal: true, vertical: false)
        }
    }
}

private struct CompactDivider: View {
    var body: some View {
        Rectangle()
            .fill(Color.primary.opacity(0.24))
            .frame(width: 1, height: 11)
    }
}

private struct CompactSystemPair: View {
    let stats: SystemStatsSnapshot
    let showDisk: Bool

    var body: some View {
        HStack(spacing: 5.5) {
            HStack(spacing: 2) {
                Text("C")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(cpuColor(stats.cpuPercent))
                Text("\(stats.cpuPercent)%")
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.primary)
            }
            HStack(spacing: 2) {
                Text("R")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(ramColor(stats.ramPercent, pressure: stats.ramPressure))
                Text("\(stats.ramPercent)%")
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(.primary)
            }
            if showDisk {
                HStack(spacing: 2) {
                    Text("D")
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(diskColor(stats.diskPercent))
                    Text("\(stats.diskPercent)%")
                        .font(.system(size: 12, weight: .semibold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
            }
        }
    }
}

private struct StatusPill: View {
    let state: BridgeActivityAttributes.ContentState

    var body: some View {
        let isActive = state.activeRuns > 0 || state.waitingApprovals > 0 || state.compactingCount > 0
        let label: String = state.waitingApprovals > 0
            ? "승인 \(state.waitingApprovals)"
            : (state.compactingCount > 0 && state.activeRuns == 0
                ? "압축 \(state.compactingCount)"
                : (state.activeRuns > 0
                    ? (state.compactingCount > 0 ? "\(state.activeRuns) 실행, 압축 \(state.compactingCount)" : "\(state.activeRuns) 실행")
                    : "Bridge 대기"))
        let tint: Color = isActive ? statusAccent(for: state) : .secondary
        Text(label)
            .font(.system(size: 12.5, weight: .bold).monospacedDigit())
            .foregroundStyle(isActive ? tint : .secondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 3.5)
            .background(tint.opacity(isActive ? 0.18 : 0.14), in: Capsule())
    }
}

private struct SectionHeader: View {
    let title: String
    let trailing: String?
    let trailingColor: Color

    init(_ title: String, trailing: String? = nil, trailingColor: Color = .secondary) {
        self.title = title
        self.trailing = trailing
        self.trailingColor = trailingColor
    }

    var body: some View {
        HStack(spacing: 6) {
            Text(title)
                .font(.system(size: 11.5, weight: .bold))
                .foregroundStyle(.secondary)
            Spacer()
            if let trailing, !trailing.isEmpty {
                Text(trailing)
                    .font(.system(size: 11, weight: .medium).monospacedDigit())
                    .foregroundStyle(trailingColor)
            }
        }
    }
}

private struct BannerContentView: View {
    let state: BridgeActivityAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: iconName(for: state))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(statusAccent(for: state))
                Text(state.activeRuns > 0 || state.waitingApprovals > 0 || state.compactingCount > 0 ? "Bridge" : "Mac 모니터")
                    .font(.system(size: 16, weight: .bold))
                Spacer()
                if state.activeRuns > 0 || state.compactingCount > 0 {
                    Text(state.startedAt, style: .timer)
                        .font(.system(size: 13.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 48, alignment: .trailing)
                }
                StatusPill(state: state)
            }
            ExpandedBodyView(state: state)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }
}

private struct ExpandedBodyView: View {
    let state: BridgeActivityAttributes.ContentState

    var body: some View {
        let hasBridgeActivity = state.activeRuns > 0 || state.waitingApprovals > 0 || state.compactingCount > 0
        VStack(alignment: .leading, spacing: 11) {
            if let approval = state.pendingApproval {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 7) {
                        Image(systemName: "hand.raised.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(.orange)
                        Text(approval.threadTitle)
                            .font(.system(size: 14, weight: .semibold))
                            .lineLimit(1)
                        Spacer()
                        Text(approval.toolName)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(.orange)
                    }
                    HStack(spacing: 8) {
                        // Allowing needs the whole command in view, so it is done in the Bridge window.
                        if let encoded = approval.threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
                           let url = URL(string: "bridge://thread/\(encoded)") {
                            Link(destination: url) {
                                Label("Bridge에서 보기", systemImage: "arrow.up.forward.app")
                                    .font(.system(size: 13, weight: .semibold))
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.regular)
                        }

                        Button(intent: ResolveBridgePermissionIntent(
                            threadId: approval.threadId,
                            requestId: approval.requestId,
                            optionId: approval.denyOptionId
                        )) {
                            Label("거절", systemImage: "xmark")
                                .font(.system(size: 13, weight: .semibold))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .controlSize(.regular)
                    }
                }
                .padding(10)
                .background(.orange.opacity(0.13), in: RoundedRectangle(cornerRadius: 11))
            }

            if hasBridgeActivity {
                let maxVisible = 5
                let list = Array(state.sessions.prefix(maxVisible))
                let hiddenCount = max(0, max(state.activeRuns, state.sessions.count) - list.count)
                if !list.isEmpty {
                    VStack(alignment: .leading, spacing: 7) {
                        SectionHeader("실행 중인 세션", trailing: "클릭해 이동", trailingColor: .secondary.opacity(0.75))
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(list) { session in
                                SessionRowView(session: session)
                            }
                            if hiddenCount > 0 {
                                Text("외 \(hiddenCount)개 실행 중")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.leading, 30)
                            }
                        }
                    }
                }
                Divider().opacity(0.28)
                VStack(alignment: .leading, spacing: 7) {
                    SectionHeader(
                        "시스템",
                        trailing: pressureBadgeText(state.stats.ramPressure),
                        trailingColor: state.stats.ramPressure >= 2 ? .red : .orange
                    )
                    CompactStatsStrip(stats: state.stats)
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    SectionHeader(
                        "시스템",
                        trailing: pressureBadgeText(state.stats.ramPressure),
                        trailingColor: state.stats.ramPressure >= 2 ? .red : .orange
                    )
                    DetailedStatsSection(stats: state.stats)
                }
            }

            if state.usage.hasAnyData {
                Divider().opacity(0.28)
                VStack(alignment: .leading, spacing: 8) {
                    SectionHeader("AI 사용량", trailing: "사용률 / 리셋", trailingColor: .secondary.opacity(0.75))
                    UsageLimitsSection(usage: state.usage)
                }
            }
        }
    }
}

private struct SessionRowView: View {
    let session: BridgeSessionSnapshot

    private var subtitleText: String {
        var parts: [String] = []
        if session.waitingApproval {
            parts.append("승인 대기")
        }
        if let proj = session.projectName, !proj.isEmpty {
            parts.append(proj)
        }
        if let tool = session.liveTool, !tool.isEmpty {
            parts.append(tool)
        }
        if session.subagentCount > 0 {
            parts.append("하위 \(session.subagentCount)")
        }
        if session.queuedCount > 0 {
            parts.append("대기 \(session.queuedCount)")
        }
        if parts.isEmpty {
            parts.append(providerDisplayName(session.provider))
        }
        return parts.joined(separator: " / ")
    }

    var body: some View {
        HStack(spacing: 9) {
            if let url = threadDeepLinkURL(session.id) {
                Link(destination: url) {
                    sessionLeadContent
                }
                .buttonStyle(.plain)
            } else {
                sessionLeadContent
            }
            Spacer(minLength: 6)
            Text(session.startedAt, style: .timer)
                .font(.system(size: 12.5, weight: .medium).monospacedDigit())
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
                .frame(width: 44, alignment: .trailing)
            if !session.waitingApproval && !session.compacting {
                Button(intent: AbortBridgeThreadIntent(threadId: session.id)) {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11, weight: .bold))
                }
                .buttonStyle(.bordered)
                .tint(.red)
                .controlSize(.small)
                .help("이 세션 중단")
            }
        }
    }

    private var sessionLeadContent: some View {
        HStack(spacing: 9) {
            ProviderIconView(
                provider: session.provider,
                size: 20,
                boxWidth: 22,
                tint: session.waitingApproval ? .orange : (session.compacting ? .secondary : providerColor(session.provider))
            )
            VStack(alignment: .leading, spacing: 1.5) {
                Text(session.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text(subtitleText)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(session.waitingApproval ? .orange : .secondary)
                    .lineLimit(1)
            }
        }
        .contentShape(Rectangle())
    }
}

private struct DetailedStatsSection: View {
    let stats: SystemStatsSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            StatBarRow(
                label: "CPU",
                valueText: "\(stats.cpuPercent)%",
                detailText: cpuLoadLabel(stats.cpuPercent),
                progress: Double(stats.cpuPercent) / 100.0,
                color: cpuColor(stats.cpuPercent)
            )
            StatBarRow(
                label: "RAM",
                valueText: "\(stats.ramPercent)%",
                detailText: formatRamDetail(used: stats.ramUsedGB, total: stats.ramTotalGB, pressure: stats.ramPressure),
                progress: Double(stats.ramPercent) / 100.0,
                color: ramColor(stats.ramPercent, pressure: stats.ramPressure)
            )
            StatBarRow(
                label: "DISK",
                valueText: "\(stats.diskPercent)%",
                detailText: formatDiskFree(stats.diskFreeGB),
                progress: Double(stats.diskPercent) / 100.0,
                color: diskColor(stats.diskPercent)
            )
        }
    }
}

private struct StatBarRow: View {
    let label: String
    let valueText: String
    let detailText: String?
    let progress: Double
    let color: Color

    var body: some View {
        HStack(spacing: 10) {
            Text(label)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(color)
                .frame(width: 42, alignment: .leading)
            MiniProgressBar(progress: progress, color: color, height: 8)
            HStack(spacing: 7) {
                if let detailText {
                    Text(detailText)
                        .font(.system(size: 12.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Text(valueText)
                    .font(.system(size: 14, weight: .bold).monospacedDigit())
                    .foregroundStyle(.primary)
                    .frame(width: 42, alignment: .trailing)
            }
            .fixedSize()
        }
    }
}

private struct CompactStatsStrip: View {
    let stats: SystemStatsSnapshot

    var body: some View {
        HStack(spacing: 12) {
            CompactStatCell(
                label: "CPU",
                value: "\(stats.cpuPercent)%",
                subtext: cpuLoadLabel(stats.cpuPercent),
                progress: Double(stats.cpuPercent) / 100.0,
                color: cpuColor(stats.cpuPercent)
            )
            CompactStatCell(
                label: "RAM",
                value: "\(stats.ramPercent)%",
                subtext: String(format: "%.1f/%.0f GB", stats.ramUsedGB, stats.ramTotalGB),
                progress: Double(stats.ramPercent) / 100.0,
                color: ramColor(stats.ramPercent, pressure: stats.ramPressure)
            )
            CompactStatCell(
                label: "DISK",
                value: "\(stats.diskPercent)%",
                subtext: formatDiskCompact(stats.diskFreeGB),
                progress: Double(stats.diskPercent) / 100.0,
                color: diskColor(stats.diskPercent)
            )
        }
    }
}

private struct CompactStatCell: View {
    let label: String
    let value: String
    let subtext: String
    let progress: Double
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 4.5) {
            HStack(spacing: 4) {
                Text(label)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(color)
                Spacer(minLength: 2)
                Text(value)
                    .font(.system(size: 14, weight: .bold).monospacedDigit())
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }
            MiniProgressBar(progress: progress, color: color, height: 6)
            Text(subtext)
                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct UsageLimitsSection: View {
    let usage: UsageLimitsSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            if let claude = usage.claude, (claude.fiveHourUsedPct != nil || claude.weeklyUsedPct != nil) {
                ProviderUsageRow(
                    provider: "claude",
                    name: "Claude",
                    baseColor: .orange,
                    snapshot: claude
                )
            }
            if let agy = usage.agy, (agy.fiveHourUsedPct != nil || agy.weeklyUsedPct != nil) {
                ProviderUsageRow(
                    provider: "agy",
                    name: "AGY",
                    baseColor: .cyan,
                    snapshot: agy
                )
            }
            if let codex = usage.codex, (codex.fiveHourUsedPct != nil || codex.weeklyUsedPct != nil) {
                ProviderUsageRow(
                    provider: "codex",
                    name: "Codex",
                    baseColor: .mint,
                    snapshot: codex
                )
            }
        }
    }
}

private struct ProviderUsageRow: View {
    let provider: String
    let name: String
    let baseColor: Color
    let snapshot: ProviderUsageSnapshot

    var body: some View {
        HStack(alignment: .center, spacing: 9) {
            HStack(spacing: 6) {
                ProviderIconView(
                    provider: provider,
                    size: 19,
                    boxWidth: 21,
                    tint: baseColor
                )
                Text(name)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }
            .frame(width: 74, alignment: .leading)

            if let h5 = snapshot.fiveHourUsedPct, let wk = snapshot.weeklyUsedPct {
                HStack(spacing: 12) {
                    UsageWindowMeter(
                        windowLabel: "5h",
                        usedPct: h5,
                        resetText: snapshot.fiveHourResetText,
                        baseColor: baseColor,
                        barHeight: 6,
                        compactReset: true
                    )
                    UsageWindowMeter(
                        windowLabel: "7d",
                        usedPct: wk,
                        resetText: snapshot.weeklyResetText,
                        baseColor: baseColor,
                        barHeight: 6,
                        compactReset: true
                    )
                }
            } else if let h5 = snapshot.fiveHourUsedPct {
                UsageWindowMeter(
                    windowLabel: "5h",
                    usedPct: h5,
                    resetText: snapshot.fiveHourResetText,
                    baseColor: baseColor,
                    barHeight: 7,
                    compactReset: false
                )
            } else if let wk = snapshot.weeklyUsedPct {
                UsageWindowMeter(
                    windowLabel: "7d",
                    usedPct: wk,
                    resetText: snapshot.weeklyResetText,
                    baseColor: baseColor,
                    barHeight: 7,
                    compactReset: false
                )
            }
        }
    }
}

private struct UsageWindowMeter: View {
    let windowLabel: String
    let usedPct: Int
    let resetText: String?
    let baseColor: Color
    let barHeight: CGFloat
    let compactReset: Bool

    var body: some View {
        let color = usageColor(usedPct, base: baseColor)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Text(windowLabel)
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(.secondary)
                Text("\(usedPct)%")
                    .font(.system(size: compactReset ? 13 : 13.5, weight: .bold).monospacedDigit())
                    .foregroundStyle(usedPct >= 80 ? color : .primary)
                Spacer(minLength: 4)
                if let reset = resetText, !reset.isEmpty {
                    Text(compactReset ? shortenResetText(reset) : "\(reset) 리셋")
                        .font(.system(size: 11, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
            }
            MiniProgressBar(progress: Double(usedPct) / 100.0, color: color, height: barHeight)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ProviderIconView: View {
    let provider: String
    let size: CGFloat
    let boxWidth: CGFloat
    let tint: Color

    var body: some View {
        let lower = provider.lowercased()
        let assetName: String? = {
            switch lower {
            case "claude": return "ClaudeIcon"
            case "agy": return "AgyIcon"
            case "codex": return "CodexIcon"
            default: return nil
            }
        }()
        // Codex glyph fills ~85% of its canvas vs ~68% for Claude/AGY, so scale slightly to match visual weight
        let drawSize = lower == "codex" ? size * 0.80 : size
        Group {
            if let assetName {
                Image(assetName)
                    .renderingMode(.template)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(width: drawSize, height: drawSize)
                    .foregroundStyle(tint)
            } else {
                Image(systemName: "sparkles")
                    .font(.system(size: size * 0.72, weight: .semibold))
                    .foregroundStyle(tint)
            }
        }
        .frame(width: boxWidth, height: size, alignment: .center)
    }
}

private struct MiniProgressBar: View {
    let progress: Double
    let color: Color
    let height: CGFloat

    var body: some View {
        let clamped = max(0.0, min(1.0, progress))
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.primary.opacity(0.16))
                Capsule()
                    .fill(color)
                    .frame(width: max(clamped > 0 ? height : 0, geo.size.width * clamped))
            }
        }
        .frame(height: height)
    }
}

private func shortenResetText(_ text: String) -> String {
    // Keep "HH:mm" as-is; shorten "12/22 15:53" to "12/22" when shown in 2-column compact meter
    if let spaceIdx = text.firstIndex(of: " "), text.contains("/") {
        return String(text[..<spaceIdx])
    }
    return text
}

private func cpuLoadLabel(_ pct: Int) -> String {
    if pct >= 85 { return "부하 높음" }
    if pct >= 60 { return "부하 보통" }
    return "여유"
}

private func pressureBadgeText(_ pressure: Int) -> String? {
    if pressure >= 2 { return "메모리 압박 높음" }
    if pressure == 1 { return "메모리 압박 주의" }
    return nil
}

private func formatRamDetail(used: Double, total: Double, pressure: Int) -> String {
    let base = String(format: "%.1f/%.0f GB", used, total)
    if pressure >= 2 { return "\(base) 높음" }
    if pressure == 1 { return "\(base) 주의" }
    return base
}

private func formatDiskFree(_ freeGB: Double) -> String {
    if freeGB >= 1000 {
        return String(format: "%.1f TB 여유", freeGB / 1000.0)
    }
    return String(format: "%.0f GB 여유", freeGB)
}

private func formatDiskCompact(_ freeGB: Double) -> String {
    if freeGB >= 1000 {
        return String(format: "%.1f TB 여유", freeGB / 1000.0)
    }
    return String(format: "%.0f GB 여유", freeGB)
}

private func cpuColor(_ pct: Int) -> Color {
    if pct >= 85 { return .red }
    if pct >= 65 { return .yellow }
    return .cyan
}

private func ramColor(_ pct: Int, pressure: Int) -> Color {
    if pressure >= 2 || pct >= 88 { return .red }
    if pressure == 1 || pct >= 75 { return .orange }
    return .mint
}

private func diskColor(_ pct: Int) -> Color {
    if pct >= 90 { return .red }
    if pct >= 80 { return .orange }
    return .teal
}

private func usageColor(_ pct: Int, base: Color) -> Color {
    if pct >= 90 { return .red }
    if pct >= 75 { return .orange }
    return base
}

private func systemSeverityAccent(_ stats: SystemStatsSnapshot) -> Color {
    if stats.ramPressure >= 2 || stats.cpuPercent >= 85 || stats.ramPercent >= 88 {
        return .red
    }
    if stats.ramPressure == 1 || stats.cpuPercent >= 65 || stats.ramPercent >= 75 {
        return .orange
    }
    return .cyan
}

private func threadDeepLinkURL(_ threadId: String) -> URL? {
    guard !threadId.isEmpty,
          let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else {
        return nil
    }
    return URL(string: "bridgelive://open?thread=\(encoded)")
}

private func deepLinkURL(for state: BridgeActivityAttributes.ContentState) -> URL? {
    if let url = threadDeepLinkURL(state.primaryThreadId) {
        return url
    }
    return URL(string: "bridgelive://open")
}

private func providerDisplayName(_ provider: String) -> String {
    switch provider.lowercased() {
    case "claude": return "Claude"
    case "agy": return "Antigravity"
    case "codex": return "Codex"
    default: return provider
    }
}

private func providerColor(_ provider: String) -> Color {
    switch provider.lowercased() {
    case "claude": return .orange
    case "agy": return .cyan
    case "codex": return .mint
    default: return .green
    }
}

private func iconName(for state: BridgeActivityAttributes.ContentState) -> String {
    if state.waitingApprovals > 0 { return "hand.raised.fill" }
    if state.compactingCount > 0 && state.activeRuns == 0 { return "arrow.trianglehead.2.clockwise" }
    if state.activeRuns > 0 { return "waveform.path.ecg" }
    return "cpu"
}

private func statusAccent(for state: BridgeActivityAttributes.ContentState) -> Color {
    if state.waitingApprovals > 0 { return .orange }
    if state.compactingCount > 0 && state.activeRuns == 0 { return .gray }
    if state.activeRuns > 0 { return providerColor(state.provider) }
    return systemSeverityAccent(state.stats)
}
