import Foundation

enum CodexUsageFetcher {
    private struct Auth {
        let accessToken: String
        let accountId: String?
    }

    static func fetch(session: URLSession) async -> ProviderUsageSnapshot? {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let authURL = home.appendingPathComponent(".codex/auth.json")

        if let data = try? Data(contentsOf: authURL), let auth = parseAuth(data),
           let url = URL(string: "https://chatgpt.com/backend-api/wham/usage") {
            var req = URLRequest(url: url)
            req.timeoutInterval = 12
            req.setValue("Bearer \(auth.accessToken)", forHTTPHeaderField: "Authorization")
            if let acc = auth.accountId, !acc.isEmpty {
                req.setValue(acc, forHTTPHeaderField: "ChatGPT-Account-Id")
            }
            req.setValue("codex-cli", forHTTPHeaderField: "User-Agent")

            if let (respData, resp) = try? await session.data(for: req),
               let http = resp as? HTTPURLResponse,
               (200..<300).contains(http.statusCode),
               let parsed = parseWham(respData) {
                return parsed
            }
        }

        return localLogFallback(home: home)
    }

    private static func parseAuth(_ data: Data) -> Auth? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let tokens = root["tokens"] as? [String: Any],
              let token = tokens["access_token"] as? String, !token.isEmpty else {
            return nil
        }
        return Auth(accessToken: token, accountId: tokens["account_id"] as? String)
    }

    private static func asDouble(_ v: Any?) -> Double? {
        if let d = v as? Double { return d }
        if let i = v as? Int { return Double(i) }
        if let n = v as? NSNumber { return n.doubleValue }
        if let s = v as? String { return Double(s) }
        return nil
    }

    private static func formatReset(_ date: Date?) -> String? {
        guard let date else { return nil }
        let df = DateFormatter()
        df.locale = Locale(identifier: "ko_KR")
        df.dateFormat = Calendar.current.isDateInToday(date) ? "HH:mm" : "M/d HH:mm"
        return df.string(from: date)
    }

    private static func parseWham(_ data: Data) -> ProviderUsageSnapshot? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rl = root["rate_limit"] as? [String: Any] else {
            return nil
        }
        let now = Date()
        func parseWin(_ raw: Any?) -> (pct: Int?, reset: String?) {
            guard let o = raw as? [String: Any] else { return (nil, nil) }
            let pct = asDouble(o["used_percent"]).map { max(0, min(100, Int($0.rounded()))) }
            var resetDate = asDouble(o["reset_at"]).map { Date(timeIntervalSince1970: $0) }
            if resetDate == nil, let after = asDouble(o["reset_after_seconds"]) {
                resetDate = now.addingTimeInterval(after)
            }
            return (pct, formatReset(resetDate))
        }
        let five = parseWin(rl["primary_window"])
        let week = parseWin(rl["secondary_window"])
        guard five.pct != nil || week.pct != nil else { return nil }
        return ProviderUsageSnapshot(
            status: "ok",
            fiveHourUsedPct: five.pct,
            weeklyUsedPct: week.pct,
            fiveHourResetText: five.reset,
            weeklyResetText: week.reset
        )
    }

    private static func findRateLimits(in value: Any) -> [String: Any]? {
        if let dict = value as? [String: Any] {
            if let rl = dict["rate_limits"] as? [String: Any] { return rl }
            for (_, child) in dict {
                if let rl = findRateLimits(in: child) { return rl }
            }
        } else if let arr = value as? [Any] {
            for child in arr {
                if let rl = findRateLimits(in: child) { return rl }
            }
        }
        return nil
    }

    private static func localLogFallback(home: URL) -> ProviderUsageSnapshot? {
        let root = home.appendingPathComponent(".codex/sessions")
        guard let enumerator = FileManager.default.enumerator(
            at: root,
            includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey]
        ) else {
            return nil
        }
        var newest: (url: URL, mtime: Date)?
        for case let url as URL in enumerator where url.pathExtension == "jsonl" {
            let mtime = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if newest == nil || mtime > newest!.mtime {
                newest = (url, mtime)
            }
        }
        guard let fileURL = newest?.url, let handle = try? FileHandle(forReadingFrom: fileURL) else {
            return nil
        }
        defer { try? handle.close() }
        let fileSize = (try? handle.seekToEnd()) ?? 0
        for chunk in [UInt64(256_000), 4_000_000] {
            let offset = fileSize > chunk ? fileSize - chunk : 0
            try? handle.seek(toOffset: offset)
            guard let data = try? handle.readToEnd() else { continue }
            let text = String(decoding: data, as: UTF8.self)
            for line in text.split(separator: "\n", omittingEmptySubsequences: true).reversed()
            where line.contains("\"rate_limits\"") {
                guard let lineData = String(line).data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: lineData),
                      let rl = findRateLimits(in: obj) else { continue }
                func parseWin(_ raw: Any?) -> (pct: Int?, reset: String?) {
                    guard let o = raw as? [String: Any] else { return (nil, nil) }
                    let pct = asDouble(o["used_percent"]).map { max(0, min(100, Int($0.rounded()))) }
                    let resetDate = asDouble(o["resets_at"]).map { Date(timeIntervalSince1970: $0) }
                    return (pct, formatReset(resetDate))
                }
                let five = parseWin(rl["primary"])
                let week = parseWin(rl["secondary"])
                if five.pct != nil || week.pct != nil {
                    return ProviderUsageSnapshot(
                        status: "ok",
                        fiveHourUsedPct: five.pct,
                        weeklyUsedPct: week.pct,
                        fiveHourResetText: five.reset,
                        weeklyResetText: week.reset
                    )
                }
            }
            if offset == 0 { break }
        }
        return nil
    }
}
