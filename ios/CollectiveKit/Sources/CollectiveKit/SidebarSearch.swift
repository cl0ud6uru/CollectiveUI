import Foundation
import Observation

/// Local bot matches remain available while the server searches conversation history.
@MainActor
@Observable
public final class SidebarSearch {
    public enum History: Equatable {
        case idle, loading, matches([SearchResult]), failed
    }

    public var text = "" {
        didSet {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed != query else { return }
            query = trimmed
            reload()
        }
    }
    public private(set) var query = ""
    public private(set) var history: History = .idle
    public private(set) var requestID = 0

    public init() {}

    public func matchingBots(in bots: [TargetOption]) -> [TargetOption] {
        guard !query.isEmpty else { return [] }
        // A hidden bot is omitted from the regular roster but still searchable by name.
        return bots.filter { "\($0.name) \($0.label ?? "")".localizedStandardContains(query) }
    }

    public func reload() {
        requestID += 1
        history = query.isEmpty ? .idle : .loading
    }

    public func load(using api: APIClient?) async {
        await load { query in
            guard let api else { throw APIError.unauthorized }
            return try await api.search(query: query)
        }
    }

    func load(after delay: Duration = .milliseconds(250), fetch: (String) async throws -> [SearchResult]) async {
        guard !query.isEmpty else { return }
        let request = requestID
        do {
            try await Task.sleep(for: delay)
            guard request == requestID, !Task.isCancelled else { return }
            let results = try await fetch(query)
            guard request == requestID, !Task.isCancelled else { return }
            var seen = Set<String>()
            history = .matches(results.filter { !$0.id.isEmpty && seen.insert($0.id).inserted })
        } catch {
            guard request == requestID, !Task.isCancelled else { return }
            history = .failed
        }
    }
}
