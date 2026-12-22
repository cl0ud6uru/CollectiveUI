import Foundation

/// An opener offered on an empty plain-model chat. Keep in step with `HOME_SUGGESTIONS` on the web.
public struct HomeSuggestion: Equatable, Sendable, Identifiable {
    public let label: String
    public let text: String

    public var id: String { label }

    public static let all = [
        HomeSuggestion(label: "Draft an email", text: "Help me draft an email about "),
        HomeSuggestion(label: "Summarize text", text: "Summarize this and list the action items:\n"),
        HomeSuggestion(label: "Explain a topic", text: "Explain in plain language: "),
        HomeSuggestion(label: "Plan a project", text: "Help me plan the steps and timeline for "),
    ]

    /// Choosing another suggestion replaces the untouched one; anything the person typed is kept.
    public static func draft(byAdding suggestion: HomeSuggestion, to current: String) -> String {
        let isBlank = current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if isBlank || all.contains(where: { $0.text == current }) { return suggestion.text }
        return current + (current.last?.isWhitespace == true ? "" : " ") + suggestion.text
    }
}
