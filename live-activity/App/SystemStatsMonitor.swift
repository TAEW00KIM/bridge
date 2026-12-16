import Darwin
import Foundation

final class SystemStatsMonitor {
    private var prevCPU: host_cpu_load_info_data_t?
    private var lastCPUPercent: Int = 0

    init() {
        _ = readCPULoad()
    }

    func sample() -> SystemStatsSnapshot {
        let cpu = sampleCPUPercent()
        let (ramPct, ramUsedGB, ramTotalGB) = sampleRAM()
        let pressure = sampleMemoryPressure()
        let (diskPct, diskFreeGB, diskTotalGB) = sampleDisk()

        return SystemStatsSnapshot(
            cpuPercent: cpu,
            ramPercent: ramPct,
            ramUsedGB: ramUsedGB,
            ramTotalGB: ramTotalGB,
            ramPressure: pressure,
            diskPercent: diskPct,
            diskFreeGB: diskFreeGB,
            diskTotalGB: diskTotalGB
        )
    }

    private func readCPULoad() -> host_cpu_load_info_data_t? {
        var info = host_cpu_load_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<host_cpu_load_info_data_t>.stride / MemoryLayout<integer_t>.stride)
        let kr = withUnsafeMutablePointer(to: &info) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, intPtr, &count)
            }
        }
        guard kr == KERN_SUCCESS else { return nil }
        if prevCPU == nil { prevCPU = info }
        return info
    }

    private func sampleCPUPercent() -> Int {
        guard let current = readCPULoad() else { return lastCPUPercent }
        guard let prev = prevCPU else {
            prevCPU = current
            return lastCPUPercent
        }
        prevCPU = current

        let userDiff = Double(current.cpu_ticks.0 &- prev.cpu_ticks.0)
        let sysDiff = Double(current.cpu_ticks.1 &- prev.cpu_ticks.1)
        let idleDiff = Double(current.cpu_ticks.2 &- prev.cpu_ticks.2)
        let niceDiff = Double(current.cpu_ticks.3 &- prev.cpu_ticks.3)

        let total = userDiff + sysDiff + idleDiff + niceDiff
        guard total > 0 else { return lastCPUPercent }

        let used = userDiff + sysDiff + niceDiff
        let pct = Int((used / total * 100.0).rounded())
        let clamped = max(0, min(100, pct))
        lastCPUPercent = clamped
        return clamped
    }

    private func sampleRAM() -> (percent: Int, usedGB: Double, totalGB: Double) {
        let totalBytes = Double(ProcessInfo.processInfo.physicalMemory)
        guard totalBytes > 0 else { return (0, 0, 0) }

        var vmStats = vm_statistics64_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64_data_t>.stride / MemoryLayout<integer_t>.stride)
        let kr = withUnsafeMutablePointer(to: &vmStats) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                host_statistics64(mach_host_self(), HOST_VM_INFO64, intPtr, &count)
            }
        }
        guard kr == KERN_SUCCESS else {
            let totalGB = (totalBytes / 1_073_741_824.0 * 10).rounded() / 10
            return (0, 0, totalGB)
        }

        let pageSize = Double(vm_kernel_page_size)
        // Matches macOS Activity Monitor "Memory Used": App Memory (internal - purgeable) + Wired + Compressed
        let appPages = max(0.0, Double(vmStats.internal_page_count) - Double(vmStats.purgeable_count))
        let wiredPages = Double(vmStats.wire_count)
        let compressedPages = Double(vmStats.compressor_page_count)
        let usedBytes = min(totalBytes, (appPages + wiredPages + compressedPages) * pageSize)

        let gbDivisor = 1_073_741_824.0
        let usedGB = (usedBytes / gbDivisor * 10.0).rounded() / 10.0
        let totalGB = (totalBytes / gbDivisor * 10.0).rounded() / 10.0
        let pct = max(0, min(100, Int((usedBytes / totalBytes * 100.0).rounded())))
        return (pct, usedGB, totalGB)
    }

    private func sampleMemoryPressure() -> Int {
        var level: Int32 = 0
        var size = MemoryLayout<Int32>.size
        let res = sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &size, nil, 0)
        guard res == 0 else { return 0 }
        // DISPATCH_MEMORYPRESSURE_NORMAL=1, WARN=2, CRITICAL=4
        if level >= 4 { return 2 }
        if level >= 2 { return 1 }
        return 0
    }

    private func sampleDisk() -> (percent: Int, freeGB: Double, totalGB: Double) {
        let rootURL = URL(fileURLWithPath: "/")
        let keys: Set<URLResourceKey> = [
            .volumeTotalCapacityKey,
            .volumeAvailableCapacityForImportantUsageKey,
            .volumeAvailableCapacityKey,
        ]
        guard let values = try? rootURL.resourceValues(forKeys: keys),
              let totalInt = values.volumeTotalCapacity,
              totalInt > 0 else {
            return (0, 0, 0)
        }
        let totalBytes = Double(totalInt)
        let availBytes: Double
        if let important = values.volumeAvailableCapacityForImportantUsage {
            availBytes = Double(important)
        } else if let plain = values.volumeAvailableCapacity {
            availBytes = Double(plain)
        } else {
            availBytes = 0
        }
        let usedBytes = max(0.0, totalBytes - availBytes)
        // Finder reports disk storage in decimal GB (1e9)
        let gbDivisor = 1_000_000_000.0
        let freeGB = (availBytes / gbDivisor * 10.0).rounded() / 10.0
        let totalGB = (totalBytes / gbDivisor * 10.0).rounded() / 10.0
        let pct = max(0, min(100, Int((usedBytes / totalBytes * 100.0).rounded())))
        return (pct, freeGB, totalGB)
    }
}
