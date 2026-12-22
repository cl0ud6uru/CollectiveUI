import Foundation

/// One tool argument as a labelled row on an approval card (the web's `approvalFields`).
public struct ApprovalField: Equatable, Sendable, Identifiable {
    public let label: String
    public let value: String

    public var id: String { label }

    /// Every argument is listed in full, because the person is approving exactly these values.
    /// Nil when the input has no named arguments to list.
    public static func fields(for input: JSONValue) -> [ApprovalField]? {
        guard case .object(let object) = input else { return nil }
        let keys = object.keys.sorted()
        let labels = keys.map(label(for:))
        return keys.indices.map { index in
            let key = keys[index]
            // Two arguments must never look like the same one.
            let isUnique = labels.filter { $0 == labels[index] }.count == 1
            return ApprovalField(label: isUnique ? labels[index] : key, value: text(for: object[key] ?? .null))
        }
    }

    private static func label(for key: String) -> String {
        switch key {
        case "url": return "Web page"
        case "q", "query": return "Search"
        case "path": return "File"
        case "id": return "ID"
        default: break
        }
        let spaced = key
            .replacingOccurrences(of: "([a-z0-9])([A-Z])", with: "$1 $2", options: .regularExpression)
            .replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
            .lowercased()
        guard let first = spaced.first else { return key }
        return first.uppercased() + spaced.dropFirst()
    }

    private static func text(for value: JSONValue) -> String {
        switch value {
        case .string(let string): return string.isEmpty ? "(empty)" : string
        case .bool(let bool): return bool ? "Yes" : "No"
        case .null: return "None"
        default: return value.prettyPrinted()
        }
    }
}
