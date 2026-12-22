import XCTest
import CollectiveKit
@testable import CollectiveUI

@MainActor
final class ChatRecoveryTests: XCTestCase {
    private var app: AppModel!
    private var draftRoot: URL!
    private var defaults: UserDefaults!
    private var suite: String!
    private var fixture: RecoveryFixture!

    override func setUp() async throws {
        draftRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        suite = "ChatRecovery.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)!
        fixture = RecoveryFixture()
        let transport = fixture!
        FixtureProtocol.handler = { transport.response($0) }
        app = AppModel(credentials: MemoryCredentials(["baseURL": "https://qa.example.invalid", "token": "fixture"]),
            defaults: defaults, draftRoot: draftRoot, session: FixtureProtocol.session(), launchDemo: false)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
        FixtureProtocol.handler = { _ in .init() }
        app = nil
        try? FileManager.default.removeItem(at: draftRoot)
        fixture = nil
    }

    private func chat() -> ChatModel {
        ChatModel(app: app, conversationId: "chat-a", newChatTarget: TargetOption(kind: "bot", id: "hermes", name: "Hermes"))
    }

    private func waitUntil(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<300 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Recovery fixture did not settle", file: file, line: line)
    }

    func testAcceptedMessageRecoveryClearsObsoleteTransportError() async {
        let model = chat()
        model.composerText = "Original request"
        model.send()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        XCTAssertEqual(model.messages.last?.plainText, "Recovered reply")
        XCTAssertNil(model.inlineError)
        XCTAssertEqual(model.avatarActivity, .idle)
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testReopeningEstablishedNewChatRouteLoadsTranscriptInsteadOfCreatingNewTurn() async {
        let model = chat()
        model.composerText = "Original request"
        model.send()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        XCTAssertTrue(model.conversationState.isEstablished)
        model.deactivate()
        let reopened = chat() // A single window may reopen with its original .newChat route.
        XCTAssertFalse(reopened.isNew)
        XCTAssertNil(reopened.newChatTarget)
        XCTAssertNil(reopened.target, "Wait for the authoritative snapshot before enabling send")
        let snapshots = fixture.snapshotCount
        await reopened.activate()
        XCTAssertGreaterThan(fixture.snapshotCount, snapshots)
        XCTAssertEqual(reopened.messages.last?.plainText, "Recovered reply")
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testLateCommandCannotNavigateReplacementSession() async {
        let gate = FixtureDeliveryGate()
        let requested = expectation(description: "Command requested")
        FixtureProtocol.handler = { request in
            if request.url?.path == "/api/chat/commands", request.httpMethod == "POST" {
                requested.fulfill()
                return .init(data: Data(#"{"title":"New chat","lines":[],"navigateTo":"/c/old-destination","conversationId":"chat-a"}"#.utf8), deliveryGate: gate)
            }
            return .init()
        }
        let model = chat()
        model.composerText = "/new"
        model.send()
        await fulfillment(of: [requested], timeout: 3)
        app.completeSignIn(token: "replacement")
        app.openConversation("replacement-chat")
        gate.release()
        await waitUntil { !model.isExecutingCommand }
        XCTAssertEqual(app.selection, .conversation("replacement-chat"))
        XCTAssertNil(model.commandResult)
    }

    func testRegenerateCannotBypassUnconfirmedMessageStatus() async {
        fixture.partialFailure = true
        fixture.snapshotStatus = 503
        let model = chat()
        model.composerText = "Request"
        model.send()
        await waitUntil { !model.isStreaming && model.needsMessageStatusCheck }
        XCTAssertEqual(model.lastAssistantMessageId, "reply-a")
        model.regenerate(assistantMessageId: "reply-a")
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertFalse(model.isStreaming)
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testAppConfirmationCannotRegenerateTheOriginalRequest() {
        let model = chat()
        model.messages = [UIMessage(id: "prompt", role: .user), UIMessage(id: "draft", role: .assistant)]
        XCTAssertTrue(model.canRegenerate)

        let confirmation = UIMessage(id: "confirmation", role: .assistant, parts: [.text(TextPart(text: "Note posted."))])
        model.messages.append(confirmation)
        XCTAssertFalse(model.canRegenerate)
        model.regenerate(assistantMessageId: confirmation.id)
        XCTAssertEqual(model.messages.map(\.id), ["prompt", "draft", "confirmation"])
        XCTAssertFalse(model.isStreaming)
        XCTAssertFalse(model.needsMessageStatusCheck)

        model.messages += [UIMessage(id: "follow-up", role: .user), UIMessage(id: "answer", role: .assistant)]
        XCTAssertTrue(model.canRegenerate)
        model.regenerate(assistantMessageId: confirmation.id)
        XCTAssertEqual(model.messages.last?.id, "answer")
        XCTAssertFalse(model.isStreaming)
        XCTAssertEqual(fixture.postCount, 0)
    }

    func testServerStreamFailureRemainsVisibleAfterHealthySnapshot() async {
        fixture.serverFailure = true
        let model = chat()
        model.composerText = "Request"
        model.send()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        XCTAssertEqual(model.inlineError, "Hermes run failed")
        XCTAssertEqual(model.avatarActivity, .attention)
        await model.load(showSpinner: false)
        XCTAssertEqual(model.inlineError, "Hermes run failed")
    }

    func testFailedStatusCheckCannotHideGenuineServerFailure() async {
        fixture.serverFailure = true
        fixture.snapshotStatus = 503
        let model = chat()
        model.composerText = "Request"
        model.send()
        await waitUntil { !model.isStreaming && !model.isCheckingMessageStatus }
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertEqual(model.inlineError, "Hermes run failed")
        fixture.snapshotStatus = 200
        await model.checkMessageStatus()
        XCTAssertFalse(model.needsMessageStatusCheck)
        XCTAssertEqual(model.inlineError, "Hermes run failed")
        XCTAssertEqual(model.avatarActivity, .attention)
    }

    func testRefreshingFailureKeepsDraftAndNeverRepeatsTheRequest() async {
        fixture.serverFailure = true
        let model = chat()
        model.composerText = "Original request"
        model.send()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        model.composerText = "Next draft\nkept separately"
        for _ in 0..<3 { await model.refreshConversation() }
        XCTAssertEqual(fixture.postCount, 1)
        XCTAssertEqual(model.composerText, "Next draft\nkept separately")
        XCTAssertEqual(model.inlineError, "Hermes run failed", "A healthy read must not disguise a failed server reply")
        model.dismissReplyError()
        XCTAssertNil(model.inlineError)
        XCTAssertTrue(model.canSend)
    }

    func testInterruptedRefreshReportsFailureThenRecoversWithoutLosingTranscript() async {
        let model = chat()
        model.composerText = "Original request"
        model.send()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        let messages = model.messages
        model.composerText = "Kept draft"
        fixture.snapshotStatus = 503
        await model.refreshConversation()
        XCTAssertNotNil(model.inlineError)
        XCTAssertEqual(model.messages, messages)
        fixture.snapshotStatus = 200
        await model.refreshConversation()
        XCTAssertNil(model.inlineError)
        XCTAssertEqual(model.composerText, "Kept draft")
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testMissingSnapshotRetainsRequestAndRetryUsesExactIdentity() async {
        fixture.omitPendingMessage = true
        let model = chat()
        model.composerText = "First line\nSecond line"
        model.send()
        await waitUntil { !model.isStreaming && model.canRetryOriginalMessage }
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertFalse(model.canRegenerate)
        XCTAssertEqual(model.composerText, "")
        let original = fixture.bodies.first
        model.composerText = "Next draft must stay separate"
        fixture.omitPendingMessage = false
        model.retryOriginalMessage()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        XCTAssertEqual(fixture.postCount, 2)
        XCTAssertEqual(fixture.bodies.last, original)
        XCTAssertEqual(Set(fixture.messageIDs).count, 1)
        XCTAssertEqual(model.messages.filter { $0.role == .user }.count, 1)
        XCTAssertEqual(model.composerText, "Next draft must stay separate")
    }

    func testRetryCannotStartBeforeItsOriginalIdentityIsDurable() async throws {
        fixture.omitPendingMessage = true
        let model = chat()
        model.composerText = "Original immutable request"
        model.send()
        await waitUntil { !model.isStreaming && model.canRetryOriginalMessage }
        let originalBody = fixture.bodies.first
        let originalID = model.conversationState.pendingSubmission?.messageId
        model.composerText = "Newer unsent draft"
        let directory = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: draftRoot, includingPropertiesForKeys: nil).first)
        let file = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first)
        let backup = file.appendingPathExtension("last-good")
        try FileManager.default.moveItem(at: file, to: backup)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        model.retryOriginalMessage()
        XCTAssertEqual(fixture.postCount, 1)
        XCTAssertFalse(model.isStreaming)
        XCTAssertEqual(model.conversationState.pendingSubmission?.messageId, originalID)
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertEqual(model.composerText, "Newer unsent draft")
        XCTAssertNotNil(model.draftPersistenceMessage)
        try FileManager.default.removeItem(at: file)
        try FileManager.default.moveItem(at: backup, to: file)
        model.retryDraftPersistence()
        XCTAssertTrue(model.canRetryOriginalMessage)
        fixture.omitPendingMessage = false
        model.retryOriginalMessage()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        XCTAssertEqual(fixture.postCount, 2)
        XCTAssertEqual(fixture.bodies.last, originalBody)
        XCTAssertEqual(model.composerText, "Newer unsent draft")
    }

    func testInterruptedSubmissionSurvivesChatReconstruction() async {
        fixture.holdStream = true
        let model = chat()
        model.composerText = "Keep this original draft"
        model.send()
        await waitUntil { fixture.postCount == 1 }
        model.deactivate()
        XCTAssertTrue(model.needsMessageStatusCheck)
        let reopened = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        XCTAssertTrue(reopened.needsMessageStatusCheck)
        XCTAssertNotNil(reopened.conversationState.pendingSubmission)
        await reopened.activate()
        XCTAssertFalse(reopened.needsMessageStatusCheck)
        XCTAssertEqual(reopened.messages.last?.plainText, "Recovered reply")
        XCTAssertNil(reopened.conversationState.pendingSubmission)
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testEmptyEOFStillRequiresPositiveAcceptanceEvidence() async {
        fixture.emptyEOF = true
        fixture.omitPendingMessage = true
        let model = chat()
        model.composerText = "Unconfirmed"
        model.send()
        await waitUntil { !model.isStreaming && model.canRetryOriginalMessage }
        XCTAssertNotNil(model.conversationState.pendingSubmission)
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testNoOpStopBeforeAdmissionRetainsIdentityUntilLaterSnapshot() async {
        await assertUnconfirmedStop(Data(#"{"cancelled":0,"signalled":0}"#.utf8), retry: false)
    }

    func testPositiveStopBeforeReplyIdentityStillRequiresAdmissionEvidence() async {
        // A conversation-level Stop can signal another run while this POST still admits.
        await assertUnconfirmedStop(Data(#"{"cancelled":0,"signalled":1}"#.utf8), retry: true)
    }

    func testMalformedStopResponseCannotConfirmCancellation() async {
        await assertUnconfirmedStop(Data(#"{"ok":true}"#.utf8), retry: false)
    }

    func testDelayedNoOpStopAfterReopeningKeepsUnknownSubmissionGuarded() async {
        await assertUnconfirmedStop(Data(#"{"cancelled":0,"signalled":0}"#.utf8), retry: true, detachBeforeAck: true)
    }

    func testNoOpStopAfterReplyIdentityDoesNotPersistFalseStopMarker() async {
        fixture.holdAcceptedStream = true
        fixture.runningReply = true
        fixture.stopResponse = Data(#"{"cancelled":0,"signalled":0}"#.utf8)
        let model = chat()
        model.composerText = "Accepted but still running"
        model.send()
        await waitUntil { model.messages.last?.id == "reply-a" }
        model.stop()
        await waitUntil { fixture.stopCount == 1 && fixture.snapshotCount > 0 && !model.isStreaming && !model.isStopping && !model.isCheckingMessageStatus }
        XCTAssertTrue(model.conversationState.stoppedReplies.isEmpty)
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertNotNil(model.conversationState.pendingSubmission)
        XCTAssertFalse(model.canSend)
        XCTAssertFalse(model.canRegenerate)
        // Reads inherited from the canceled stream cannot apply; an explicit read
        // supplies the positive acceptance evidence without a false Stop marker.
        await model.checkMessageStatus()
        XCTAssertTrue(model.hasDetachedReply)
        XCTAssertFalse(model.canSend)
        XCTAssertFalse(model.canRegenerate)
        XCTAssertNil(model.conversationState.pendingSubmission, "The snapshot positively confirmed the original message")
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testUnconfirmedGroupSendRetriesItsOriginalIdentityAfterReopening() async throws {
        fixture.group = true
        fixture.omitPendingMessage = true
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.activate()
        model.composerText = "First group message"
        model.send()
        await waitUntil { !model.isStreaming && model.canRetryOriginalMessage }
        let original = try XCTUnwrap(fixture.bodies.first)
        model.composerText = "Separate draft"
        model.deactivate()
        let reopened = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await reopened.activate()
        XCTAssertTrue(reopened.isGroup)
        XCTAssertFalse(reopened.canSend)
        XCTAssertTrue(reopened.canRetryOriginalMessage)
        fixture.omitPendingMessage = false
        reopened.retryOriginalMessage()
        await waitUntil { !reopened.isStreaming && !reopened.needsMessageStatusCheck }
        XCTAssertEqual(fixture.bodies, [original, original])
        XCTAssertEqual(reopened.messages.filter { $0.role == .user }.count, 1)
        XCTAssertEqual(reopened.composerText, "Separate draft")
        XCTAssertTrue(reopened.canSend)
        reopened.deactivate()
    }

    func testSavedUnansweredGroupPromptRequiresExplicitReplyRetryAfterReopening() async throws {
        fixture.group = true
        fixture.omitPendingReply = true
        let model = chat()
        await model.activate()
        model.composerText = "Ask the group"
        model.send()
        await waitUntil { !model.isStreaming && model.canRetryOriginalMessage }
        let original = try XCTUnwrap(fixture.bodies.first?.objectValue)
        model.composerText = "My next question"
        model.deactivate()

        let reopened = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await reopened.activate()
        await reopened.checkMessageStatus()
        XCTAssertEqual(fixture.postCount, 1)
        XCTAssertEqual(reopened.retryOriginalMessageTitle, "Retry group reply")
        XCTAssertTrue(reopened.canSend, "A saved prompt's optional retry must not block the next draft")
        reopened.retryOriginalMessage()
        reopened.retryOriginalMessage()
        await waitUntil { fixture.postCount == 2 && !reopened.isStreaming && reopened.canRetryOriginalMessage }
        let originalID = try XCTUnwrap(original["message"]?["id"]?.stringValue)
        XCTAssertEqual(fixture.messageIDs, [originalID, originalID])
        XCTAssertEqual(fixture.bodies.last?["recoverGroupReply"], .bool(true))

        // The original attempt may finish while a guarded retry is refused.
        // A read must surface its saved child even when the snapshot still selects the prompt.
        fixture.omitPendingReply = false
        fixture.selectedLeaf = originalID
        await reopened.checkMessageStatus()
        XCTAssertEqual(fixture.postCount, 2)
        XCTAssertEqual(reopened.messages.map(\.role), [.user, .assistant])
        XCTAssertFalse(reopened.canRetryOriginalMessage)
        XCTAssertNil(reopened.conversationState.pendingSubmission)
        XCTAssertEqual(reopened.composerText, "My next question")
        XCTAssertTrue(reopened.canSend)
        reopened.deactivate()
    }

    func testOpeningAnUnansweredGroupPromptCanRecoverWithoutALocalSubmission() async {
        fixture.group = true
        fixture.omitPendingReply = true
        let prompt = UIMessage(id: "saved-elsewhere", role: .user, parts: [.text(TextPart(text: "Question from another device"))])
        fixture.user = prompt
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.activate()
        XCTAssertNil(model.conversationState.pendingSubmission)
        XCTAssertTrue(model.canRetryOriginalMessage)
        model.composerText = "Independent next question"
        XCTAssertTrue(model.canSend)
        model.retryOriginalMessage()
        await waitUntil { fixture.postCount == 1 && !model.isStreaming && model.canRetryOriginalMessage }
        XCTAssertEqual(fixture.bodies.first?["recoverGroupReply"], .bool(true))
        XCTAssertEqual(fixture.messageIDs, [prompt.id])
        XCTAssertEqual(model.composerText, "Independent next question")
        model.deactivate()
    }

    func testGroupRetryLoadsALateAnswerWithoutPostingFromAnotherDevice() async {
        fixture.group = true
        fixture.omitPendingReply = true
        fixture.user = UIMessage(id: "saved-elsewhere", role: .user, parts: [.text(TextPart(text: "Existing question"))])
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.activate()
        XCTAssertTrue(model.canRetryOriginalMessage)
        fixture.omitPendingReply = false
        fixture.selectedLeaf = fixture.user?.id
        model.retryOriginalMessage()
        await waitUntil { model.messages.last?.id == "reply-a" && !model.isCheckingMessageStatus }
        XCTAssertEqual(fixture.postCount, 0)
        XCTAssertFalse(model.canRetryOriginalMessage)
        model.deactivate()
    }

    func testOversizedImportKeepsItsErrorOnTheOriginalDraft() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        defer { try? FileManager.default.removeItem(at: url) }
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(Multipart.maximumFileBytes) + 1)
        try handle.close()
        let model = chat()
        model.composerText = "Keep my draft"
        model.importFile(at: url)
        XCTAssertTrue(model.isUploading)
        let reopened = chat()
        let other = ChatModel(app: app, conversationId: "another-chat", newChatTarget: nil)
        await waitUntil { !reopened.isUploading }
        XCTAssertEqual(reopened.attachments.count, 1)
        XCTAssertEqual(reopened.attachments.first?.errorText, AttachmentSizeError.tooLarge.localizedDescription)
        XCTAssertTrue(other.attachments.isEmpty)
        XCTAssertEqual(reopened.composerText, "Keep my draft")
        XCTAssertFalse(reopened.canSend)
        reopened.removeAttachment(id: try XCTUnwrap(reopened.attachments.first?.id))
        XCTAssertTrue(reopened.canSend)
    }

    func testGroupStopStillClosesRequestWithZeroRunCounts() async {
        fixture.group = true
        fixture.holdStream = true
        fixture.stopResponse = Data(#"{"cancelled":0,"signalled":0}"#.utf8)
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.activate()
        XCTAssertTrue(model.isGroup)
        model.composerText = "Group request"
        model.send()
        await waitUntil { fixture.postCount == 1 }
        model.stop()
        await waitUntil { fixture.stopCount == 1 && !model.isStreaming && !model.isStopping && model.conversationState.pendingSubmission == nil }
        XCTAssertFalse(model.needsMessageStatusCheck)
        XCTAssertNil(model.conversationState.pendingSubmission)
        XCTAssertNil(model.inlineError)
        model.composerText = "Next group request"
        XCTAssertTrue(model.canSend)
        model.deactivate()
    }

    private func assertUnconfirmedStop(_ response: Data, retry: Bool, detachBeforeAck: Bool = false) async {
        fixture.holdStream = true
        fixture.omitPendingMessage = true
        fixture.stopResponse = response
        fixture.stopGate = detachBeforeAck ? FixtureDeliveryGate() : nil
        fixture.snapshotDelay = 0.05
        let model = chat()
        model.composerText = "Original request before admission"
        model.send()
        await waitUntil { fixture.postCount == 1 }
        let original = model.conversationState.pendingSubmission
        XCTAssertNotNil(original)
        model.composerText = "Newer composer draft"
        model.stop()
        var reopenedBeforeAck: ChatModel?
        if detachBeforeAck {
            model.deactivate()
            let early = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
            reopenedBeforeAck = early
            await early.activate()
            XCTAssertNotNil(early.conversationState.stopOperation, "Stop acknowledgement is still pending")
            XCTAssertEqual(early.conversationState.pendingSubmission?.body, original?.body)
            fixture.stopGate?.release()
        }
        await waitUntil { fixture.stopCount == 1 && fixture.snapshotCount > 0 && model.conversationState.stopOperation == nil && !model.isStreaming && !model.isStopping && !model.isCheckingMessageStatus }
        if let early = reopenedBeforeAck {
            XCTAssertTrue(early.needsMessageStatusCheck)
            XCTAssertFalse(early.canSend)
            XCTAssertFalse(early.canRegenerate)
            XCTAssertTrue(early.conversationState.stoppedReplies.isEmpty)
            XCTAssertEqual(early.conversationState.pendingSubmission?.body, original?.body)
            XCTAssertEqual(early.composerText, "Newer composer draft")
            XCTAssertEqual(early.inlineError, "The server hasn't confirmed your message yet. Check again, or retry the original message safely.")
            early.deactivate()
        }
        XCTAssertEqual(model.conversationState.pendingSubmission?.messageId, original?.messageId)
        XCTAssertEqual(model.conversationState.pendingSubmission?.body, original?.body)
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertFalse(model.canSend)
        XCTAssertFalse(model.canRegenerate)
        XCTAssertTrue(model.conversationState.stoppedReplies.isEmpty)
        XCTAssertEqual(model.composerText, "Newer composer draft")
        model.send()
        XCTAssertEqual(fixture.postCount, 1)

        model.deactivate()
        let reopened = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await reopened.activate()
        XCTAssertEqual(reopened.conversationState.pendingSubmission?.messageId, original?.messageId)
        XCTAssertTrue(reopened.needsMessageStatusCheck)
        XCTAssertFalse(reopened.canSend)
        XCTAssertFalse(reopened.canRegenerate)
        XCTAssertTrue(reopened.conversationState.stoppedReplies.isEmpty)

        fixture.holdStream = false
        fixture.omitPendingMessage = false
        if retry {
            XCTAssertTrue(reopened.canRetryOriginalMessage)
            reopened.retryOriginalMessage()
            await waitUntil { !reopened.isStreaming && !reopened.needsMessageStatusCheck }
            XCTAssertEqual(fixture.postCount, 2)
            XCTAssertEqual(fixture.bodies.last, original?.body)
            XCTAssertEqual(Set(fixture.messageIDs).count, 1)
        } else {
            await reopened.checkMessageStatus()
            XCTAssertEqual(fixture.postCount, 1)
        }
        XCTAssertFalse(reopened.needsMessageStatusCheck)
        XCTAssertNil(reopened.conversationState.pendingSubmission)
        XCTAssertTrue(reopened.conversationState.stoppedReplies.isEmpty)
        XCTAssertEqual(reopened.messages.last?.plainText, "Recovered reply")
        XCTAssertEqual(reopened.composerText, "Newer composer draft")
        XCTAssertTrue(reopened.canSend)
        XCTAssertTrue(reopened.canRegenerate)
        reopened.deactivate()
    }

    func testPendingRequestAndGateSurviveDiskRelaunch() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let server = URL(string: "https://qa.example.invalid")!
        let first = ConversationStateStore(server: server, token: "fixture", root: root)
        let state = first.state(for: "chat-a")
        let file = ComposerAttachment(id: UUID(), filename: "notes.txt", mediaType: "text/plain", progress: 1,
            uploaded: UploadedFile(id: "file", url: "/api/files/file", filename: "notes.txt", mediaType: "text/plain", readable: true))
        state.pendingSubmission = PendingChatSubmission(messageId: "immutable-id", text: "Original\nDraft", attachments: [file],
            body: .object(["conversationId": "chat-a", "parentId": "original-parent", "literalSlash": true]))
        state.requiresStatusCheck = true
        state.pendingCommand = PendingCommandAttempt(text: "/new", nextId: "immutable-destination")
        first.flush()
        let restored = ConversationStateStore(server: server, token: "fixture", root: root).state(for: "chat-a")
        XCTAssertTrue(restored.requiresStatusCheck)
        XCTAssertEqual(restored.pendingSubmission?.messageId, "immutable-id")
        XCTAssertEqual(restored.pendingSubmission?.text, "Original\nDraft")
        XCTAssertEqual(restored.pendingSubmission?.attachments, [file])
        XCTAssertEqual(restored.pendingSubmission?.body, state.pendingSubmission?.body)
        XCTAssertEqual(restored.pendingCommand?.nextId, "immutable-destination")
        let other = ConversationStateStore(server: server, token: "different", root: root).state(for: "chat-a")
        XCTAssertNil(other.pendingSubmission)
        XCTAssertFalse(other.requiresStatusCheck)
        XCTAssertNil(other.pendingCommand)
    }

    func testRepeatedStatusChecksUseOneRequest() async {
        fixture.snapshotStatus = 503
        fixture.snapshotDelay = 0.3
        let model = chat()
        model.composerText = "Request"
        model.send()
        // Finish the automatic failed reconciliation before starting the manual
        // single-flight check. The gate is set before that initial read completes.
        await waitUntil { !model.isStreaming && model.needsMessageStatusCheck && !model.isCheckingMessageStatus }
        let previousCount = fixture.snapshotCount
        fixture.snapshotStatus = 200
        fixture.snapshotDelay = 0.3
        let first = Task { await model.checkMessageStatus() }
        await waitUntil { fixture.snapshotCount > previousCount }
        await model.checkMessageStatus()
        await first.value
        XCTAssertEqual(fixture.snapshotCount, previousCount + 1)
        XCTAssertNil(model.inlineError)
        XCTAssertFalse(model.needsMessageStatusCheck)
    }

    func testOlderSnapshotCannotOverwriteAReplacementReply() async {
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.load(showSpinner: false)
        fixture.snapshotDelay = 0.4
        let initialCount = fixture.snapshotCount
        let oldLoad = Task { await model.load(showSpinner: false) }
        await waitUntil { fixture.snapshotCount > initialCount }
        fixture.snapshotDelay = 0
        model.composerText = "New request"
        model.send()
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        await oldLoad.value
        XCTAssertEqual(model.messages.last?.plainText, "Recovered reply")
        XCTAssertEqual(model.messages.filter { $0.role == .user }.count, 1)
    }

    func testFailedAttachmentPreventsSilentPartialSend() {
        let model = chat()
        model.composerText = "Please read the file"
        model.attachments = [.init(id: UUID(), filename: "report.pdf", mediaType: "application/pdf", progress: 1,
            uploaded: nil, errorText: "Upload failed")]
        XCTAssertFalse(model.canSend)
        model.send()
        XCTAssertEqual(model.composerText, "Please read the file")
        XCTAssertEqual(model.attachments.count, 1)
        XCTAssertEqual(fixture.postCount, 0)
    }

    func testStarterIsSentWithoutTouchingTheTypedDraft() async {
        let model = chat()
        model.composerText = "My unsent draft"
        model.sendStarter("Plan my week")
        XCTAssertEqual(model.composerText, "My unsent draft")
        XCTAssertEqual(model.messages.last?.plainText, "Plan my week")
        await waitUntil { !model.isStreaming && !model.needsMessageStatusCheck }
        XCTAssertEqual(fixture.postCount, 1)
        XCTAssertEqual(fixture.user?.plainText, "Plan my week")
        XCTAssertEqual(model.composerText, "My unsent draft")
    }

    func testUnavailableStarterExplainsWhyAndLeavesTheComposerAlone() {
        for errorText in [nil, "Upload failed"] {
            let model = chat()
            model.composerText = "My unsent draft"
            model.attachments = [.init(id: UUID(), filename: "report.pdf", mediaType: "application/pdf", progress: 0,
                uploaded: nil, errorText: errorText)]
            model.sendStarter("Plan my week")
            XCTAssertNotNil(model.alertMessage)
            XCTAssertEqual(model.composerText, "My unsent draft")
            XCTAssertEqual(model.attachments.count, 1)
            XCTAssertTrue(model.messages.isEmpty)
        }
        XCTAssertEqual(fixture.postCount, 0)
    }

    func testCommandStarterKeepsTheTypedDraft() async {
        var target = TargetOption(kind: "bot", id: "hermes", name: "Hermes")
        target.hermes = true
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: target)
        model.composerText = "My unsent draft"
        model.sendStarter("/status")
        await waitUntil { fixture.commandBodies.count == 1 && !model.isExecutingCommand }
        XCTAssertEqual(fixture.commandBodies.first?["text"], "/status")
        XCTAssertEqual(model.composerText, "My unsent draft")
        XCTAssertEqual(fixture.postCount, 0)
    }

    func testExhaustedResumeBudgetKeepsRunningStateAndAllowsExplicitReconnect() async {
        fixture.runningReply = true
        let model = chat()
        await model.activate()
        model.composerText = "Request"
        model.send()
        await waitUntil { fixture.resumeCount == 2 && !model.isStreaming && !model.isCheckingMessageStatus }
        XCTAssertTrue(model.hasDetachedReply)
        XCTAssertEqual(model.statusLabel, "Reply still running")
        model.composerText = "Next request"
        XCTAssertFalse(model.canSend)
        XCTAssertFalse(model.canRegenerate)
        model.resume()
        await waitUntil { fixture.resumeCount == 3 && !model.isStreaming && !model.isCheckingMessageStatus }
        XCTAssertTrue(model.hasDetachedReply)
        XCTAssertEqual(fixture.postCount, 1)
    }

    func testFreshChatRetryRetainsDestinationAcrossReconstructedModels() async {
        let model = chat()
        model.composerText = "/new"
        model.send()
        await waitUntil { fixture.commandBodies.count == 1 && !model.isExecutingCommand }
        model.deactivate()
        let reopened = chat()
        reopened.send()
        await waitUntil { fixture.commandBodies.count == 2 && !reopened.isExecutingCommand }
        XCTAssertEqual(fixture.commandBodies.first?["newConversationId"], fixture.commandBodies.last?["newConversationId"])
        XCTAssertEqual(reopened.composerText, "/new")
        XCTAssertEqual(fixture.postCount, 0)
    }

    func testBothYoloToggleSpellingsRequireStatusBeforeRetry() async {
        for command in ["/yolo", "/hermes yolo"] {
            var target = TargetOption(kind: "bot", id: "hermes", name: "Hermes")
            target.hermes = true
            let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: target)
            model.composerText = command
            model.send()
            await waitUntil { !model.isExecutingCommand }
            XCTAssertTrue(model.commandError?.contains("Check /yolo status") == true)
            XCTAssertFalse(model.commandError?.contains("you can retry") == true)
            XCTAssertEqual(model.composerText, command)
        }
    }

    func testStatusCommandDoesNotDiscardUncertainFreshChatDestination() async {
        var target = TargetOption(kind: "bot", id: "hermes", name: "Hermes")
        target.hermes = true
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: target)
        model.composerText = "/new"
        model.send()
        await waitUntil { fixture.commandBodies.count == 1 && !model.isExecutingCommand }
        let destination = fixture.commandBodies.first?["newConversationId"]
        model.composerText = "/status"
        model.send()
        await waitUntil { fixture.commandBodies.count == 2 && !model.isExecutingCommand }
        XCTAssertNotNil(model.commandResult)
        let reopened = ChatModel(app: app, conversationId: "chat-a", newChatTarget: target)
        reopened.composerText = "/reset"
        reopened.send()
        await waitUntil { fixture.commandBodies.count == 3 && !reopened.isExecutingCommand }
        XCTAssertEqual(fixture.commandBodies.last?["newConversationId"], destination)
        XCTAssertEqual(fixture.postCount, 0)
    }

    func testHistoricalFileRejectionAndUnconfirmedCancellationKeepResetDraftAndFence() async {
        fixture.unconfirmedCancellation = true
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.activate()
        XCTAssertTrue(model.messages.last?.plainText.contains("No files or prompt were sent") == true)
        model.composerText = "/reset"
        model.send()
        await waitUntil { fixture.commandBodies.count == 1 && !model.isExecutingCommand }
        let destination = model.conversationState.pendingCommand?.nextId
        XCTAssertNotNil(destination)
        XCTAssertEqual(model.commandError, RecoveryFixture.cancellationError + " Your draft has been kept.")
        XCTAssertEqual(model.composerText, "/reset")

        model.checkHermesStatus()
        model.checkHermesStatus()
        await waitUntil { fixture.commandBodies.count == 2 && !model.isExecutingCommand }
        XCTAssertEqual(fixture.commandBodies.last?["text"], "/status")
        XCTAssertEqual(model.commandResult?.lines, [RecoveryFixture.unconfirmedStatus])
        XCTAssertEqual(model.composerText, "/reset")
        XCTAssertEqual(model.conversationState.pendingCommand?.nextId, destination)
        XCTAssertNil(app.selection)
        XCTAssertEqual(fixture.postCount, 0)
        XCTAssertEqual(model.messages.count, 2)
    }

    func testHermesStatusInspectionPreservesUnconfirmedSubmissionAndNewerDraft() async {
        fixture.unconfirmedCancellation = true
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        await model.activate()
        let original = PendingChatSubmission(messageId: "unconfirmed-original", text: "Earlier request", attachments: [],
            body: .object(["conversationId": "chat-a"]))
        model.conversationState.pendingSubmission = original
        model.needsMessageStatusCheck = true
        model.composerText = "/reset"
        XCTAssertFalse(model.canSend)
        XCTAssertFalse(model.canRegenerate)
        XCTAssertTrue(model.canCheckHermesStatus)
        model.checkHermesStatus()
        await waitUntil { fixture.commandBodies.count == 1 && !model.isExecutingCommand }
        XCTAssertTrue(model.needsMessageStatusCheck)
        XCTAssertEqual(model.conversationState.pendingSubmission?.messageId, original.messageId)
        XCTAssertEqual(model.composerText, "/reset")
        XCTAssertEqual(model.commandResult?.lines, [RecoveryFixture.unconfirmedStatus])
        XCTAssertFalse(model.canSend)
        XCTAssertFalse(model.canRegenerate)
        XCTAssertEqual(fixture.postCount, 0)
        XCTAssertNil(app.selection)
    }
}

private final class RecoveryFixture: @unchecked Sendable {
    static let cancellationError = "Hermes cancellation is not confirmed. Use /stop to retry or /status to check before continuing."
    static let unconfirmedStatus = "Cancellation requested; upstream identity is not recorded yet. Retry /stop after the worker settles."
    var unconfirmedCancellation = false
    var partialFailure = false
    var serverFailure = false
    var omitPendingMessage = false
    var omitPendingReply = false
    var selectedLeaf: String?
    var holdStream = false
    var holdAcceptedStream = false
    var emptyEOF = false
    var runningReply = false
    var group = false
    var stopResponse = Data(#"{"cancelled":0,"signalled":1}"#.utf8)
    var stopGate: FixtureDeliveryGate?
    private(set) var stopCount = 0
    private(set) var resumeCount = 0
    private(set) var commandBodies: [JSONValue] = []
    private(set) var bodies: [JSONValue] = []
    private(set) var messageIDs: [String] = []
    var snapshotStatus = 200
    var snapshotDelay: TimeInterval = 0
    private(set) var snapshotCount = 0
    private(set) var postCount = 0
    var user: UIMessage?

    func response(_ request: URLRequest) -> FixtureProtocol.Reply {
        if request.url?.path == "/api/chat/chat-a/stop" {
            stopCount += 1
            return .init(data: stopResponse, deliveryGate: stopGate)
        }
        if request.url?.path == "/api/chat/commands", request.httpMethod == "POST" {
            if let body = FixtureProtocol.body(request) {
                commandBodies.append(body)
                if body["text"]?.stringValue == "/status" {
                    if unconfirmedCancellation {
                        let result: JSONValue = .object(["title": "Chat status", "lines": .array([.string(Self.unconfirmedStatus)])])
                        return .init(data: try! JSONEncoder().encode(result), delay: 0.1)
                    }
                    return .init(data: Data(#"{"title":"Status","lines":["Idle"]}"#.utf8))
                }
            }
            if unconfirmedCancellation {
                return .init(status: 409, data: try! JSONEncoder().encode(JSONValue.object(["error": .string(Self.cancellationError)])))
            }
            return .init(status: 502)
        }
        if request.url?.path == "/api/chat/chat-a/stream" {
            resumeCount += 1
            return .init(status: 502)
        }
        if request.url?.path == "/api/chat" {
            postCount += 1
            if let body = FixtureProtocol.body(request) {
                bodies.append(body)
                if let id = body["message"]?["id"]?.stringValue { messageIDs.append(id) }
            }
            if let raw = bodies.last?["message"], let data = try? JSONEncoder().encode(raw) {
                user = try? JSONDecoder().decode(UIMessage.self, from: data)
            }
            if emptyEOF || holdStream {
                return .init(contentType: "text/event-stream", data: Data(), finish: !holdStream)
            }
            if partialFailure || serverFailure || holdAcceptedStream {
                var chunks = [#"{"type":"start","messageId":"reply-a"}"#, #"{"type":"text-start","id":"t"}"#,
                    #"{"type":"text-delta","id":"t","delta":"Partial reply"}"#]
                if serverFailure { chunks += [#"{"type":"error","errorText":"Hermes run failed"}"#, #"{"type":"finish","finishReason":"error"}"#] }
                let sse = chunks.map { "data: " + $0 + "\n\n" }.joined() + (serverFailure ? "data: [DONE]\n\n" : "")
                return .init(contentType: "text/event-stream", data: Data(sse.utf8), finish: !holdAcceptedStream,
                    error: partialFailure ? URLError(.networkConnectionLost) : nil, errorDelay: 0.1)
            }
            return .init(status: 502, data: Data(#"{"error":"Connection interrupted"}"#.utf8))
        }
        if request.url?.path == "/api/chat/chat-a" {
            snapshotCount += 1
            var rows: [JSONValue] = []
            if unconfirmedCancellation {
                rows = [.object(["id": "historical-user", "parentId": .null,
                    "message": UIMessage(id: "historical-user", role: .user, parts: [.text(TextPart(text: "Please inspect this file"))]).toJSON()]),
                    .object(["id": "reply-a", "parentId": "historical-user", "message": UIMessage(id: "reply-a", role: .assistant,
                        parts: [.text(TextPart(text: "Hermes refused the request. This Hermes server does not support original-file delivery yet. No files or prompt were sent.", state: "done"))]).toJSON()])]
            }
            if let user, !omitPendingMessage {
                rows = [.object(["id": .string(user.id), "parentId": .null, "message": user.toJSON()])]
                if !omitPendingReply {
                    rows.append(.object(["id": "reply-a", "parentId": .string(user.id), "message": UIMessage(id: "reply-a", role: .assistant,
                        parts: [.text(TextPart(text: "Recovered reply", state: "done"))]).toJSON()]))
                }
            }
            let snapshot: JSONValue = .object(["conversationId": "chat-a", "target": .object(["kind": "bot", "id": "hermes", "name": "Hermes", "hermes": .bool(unconfirmedCancellation)]),
                "summary": .object(["id": "chat-a", "title": "Fixture chat", "isGroup": .bool(group)]),
                "initialRows": .array(rows), "initialLeafId": selectedLeaf.map(JSONValue.string) ?? rows.last?["id"] ?? .null, "resume": .bool(runningReply)])
            return .init(status: snapshotStatus, data: try! JSONEncoder().encode(snapshot), delay: snapshotDelay)
        }
        return .init()
    }
}
