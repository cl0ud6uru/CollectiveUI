import Foundation
import CollectiveKit

/// Reuse the immutable request identity after uncertain acceptance. The server's
/// message primary key prevents a retry from inserting a second prompt in a direct or group chat.
struct PendingChatSubmission: Codable {
    let messageId: String
    let text: String
    let attachments: [ComposerAttachment]
    let body: JSONValue
    var wasRetried = false
}

/// /new and /reset reuse their destination when an uncertain command is retried.
struct PendingCommandAttempt: Codable {
    let text: String
    let nextId: String
}
