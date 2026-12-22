import XCTest
import CollectiveKit
@testable import CollectiveUI

/// A reply that waits for delegated tasks has no event stream, so the open chat follows its saved run.
@MainActor
final class DelegatedWaitTests: XCTestCase {
    private var app: AppModel!
    private var draftRoot: URL!
    private var defaults: UserDefaults!
    private var suite: String!
    private var fixture: DelegatedWaitFixture!

    override func setUp() async throws {
        draftRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        suite = "DelegatedWait.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)!
        fixture = DelegatedWaitFixture()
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

    private func openChat() async -> ChatModel {
        let model = ChatModel(app: app, conversationId: "chat-a", newChatTarget: nil)
        model.taskPollInterval = .milliseconds(20)
        await model.activate()
        return model
    }

    private func waitUntil(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<300 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Delegated wait fixture did not settle", file: file, line: line)
    }

    /// Lets a read that already started finish, then checks that no further ones follow.
    private func assertPollingStopped(file: StaticString = #filePath, line: UInt = #line) async {
        try? await Task.sleep(for: .milliseconds(100))
        let count = fixture.snapshotCount
        try? await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(fixture.snapshotCount, count, file: file, line: line)
    }

    func testWaitingReplyKeepsStopAndContinuesByItself() async {
        let model = await openChat()
        model.composerText = "Next request"
        XCTAssertTrue(model.isWaitingForTasks)
        XCTAssertEqual(model.statusLabel, "Waiting for delegated tasks")
        XCTAssertEqual(model.avatarActivity, .working)
        XCTAssertTrue(model.canStop)
        XCTAssertFalse(model.canSend)
        await waitUntil { fixture.snapshotCount >= 5 }
        XCTAssertTrue(model.isWaitingForTasks)
        XCTAssertEqual(fixture.resumeCount, 0, "There is no stream to reconnect to while the tasks run")

        fixture.status = "running"
        await waitUntil { model.canSend }
        XCTAssertEqual(fixture.resumeCount, 1)
        XCTAssertEqual(model.messages.last?.plainText, "Final answer")
        XCTAssertFalse(model.isWaitingForTasks)
        XCTAssertFalse(model.canStop)
        await assertPollingStopped()
        model.deactivate()
    }

    func testWaitingRestoresResumeAttemptsForTheNextSegment() async {
        fixture.status = "running"
        fixture.failsStream = true
        let model = await openChat()
        await waitUntil { fixture.resumeCount == 2 && !model.isStreaming && !model.isCheckingMessageStatus }
        XCTAssertEqual(model.statusLabel, "Reply still running")

        fixture.status = "waiting_tasks"
        await model.refreshConversation()
        XCTAssertTrue(model.isWaitingForTasks)
        fixture.failsStream = false
        fixture.status = "running"
        await waitUntil { model.messages.last?.plainText == "Final answer" && !model.isStreaming }
        XCTAssertEqual(fixture.resumeCount, 3)
        model.deactivate()
    }

    func testAnswerFinishedBetweenReadsLoadsWithoutAStream() async {
        let model = await openChat()
        fixture.status = nil
        await waitUntil { !model.isWaitingForTasks }
        XCTAssertEqual(model.messages.last?.plainText, "Final answer")
        XCTAssertFalse(model.hasDetachedReply)
        XCTAssertEqual(fixture.resumeCount, 0)
        await assertPollingStopped()
        model.deactivate()
    }

    func testFailedReadKeepsWaitingQuietly() async {
        let model = await openChat()
        fixture.snapshotStatus = 503
        let count = fixture.snapshotCount
        await waitUntil { fixture.snapshotCount >= count + 2 }
        XCTAssertTrue(model.isWaitingForTasks)
        XCTAssertNil(model.inlineError)
        fixture.snapshotStatus = 200
        fixture.status = nil
        await waitUntil { model.messages.last?.plainText == "Final answer" }
        model.deactivate()
    }

    func testStopCancelsAWaitingReply() async {
        let model = await openChat()
        model.stop()
        XCTAssertTrue(model.isStopping)
        await waitUntil { !model.isStopping && !model.canStop }
        await waitUntil { model.messages.last?.plainText == "Final answer" }
        XCTAssertEqual(fixture.stopCount, 1)
        XCTAssertEqual(fixture.stoppedMessageId, "user-a")
        XCTAssertNil(model.inlineError)
        XCTAssertFalse(model.hasDetachedReply)
        XCTAssertEqual(fixture.resumeCount, 0)
        await assertPollingStopped()
        model.deactivate()
    }

    func testStopThatArrivesAfterTheTasksFinishedShowsTheAnswer() async {
        let model = await openChat()
        fixture.stopFindsNothing = true
        model.stop()
        await waitUntil { !model.isStopping && !model.isWaitingForTasks }
        XCTAssertEqual(model.messages.last?.plainText, "Final answer")
        XCTAssertNil(model.inlineError)
        XCTAssertTrue(model.conversationState.stoppedReplies.isEmpty)
        model.deactivate()
    }

    func testPollingEndsWithTheChatAndReturnsWhenItReopens() async {
        let model = await openChat()
        model.deactivate()
        await assertPollingStopped()
        XCTAssertGreaterThan(fixture.snapshotCount, 0)
        await model.activate()
        fixture.status = nil
        await waitUntil { model.messages.last?.plainText == "Final answer" }
        model.deactivate()
    }

    func testPollingEndsWhenTheAccountChanges() async {
        let model = await openChat()
        app.completeSignIn(token: "second-token")
        await assertPollingStopped()
        model.stop()
        XCTAssertFalse(model.isStopping)
        XCTAssertEqual(fixture.stopCount, 0)
        model.deactivate()
    }

    func testReadOnlyTaskChatDoesNotPollTwice() async {
        fixture.source = "delegation"
        let model = await openChat()
        XCTAssertTrue(model.isWaitingForTasks)
        await assertPollingStopped()
        XCTAssertEqual(fixture.snapshotCount, 1)
        model.deactivate()
    }
}

private final class DelegatedWaitFixture: @unchecked Sendable {
    /// The active run's status; nil once the reply is final.
    var status: String? = "waiting_tasks"
    var source = "chat"
    var failsStream = false
    var stopFindsNothing = false
    var snapshotStatus = 200
    private(set) var snapshotCount = 0
    private(set) var resumeCount = 0
    private(set) var stopCount = 0
    private(set) var stoppedMessageId: String?

    func response(_ request: URLRequest) -> FixtureProtocol.Reply {
        switch request.url?.path {
        case "/api/chat/chat-a/stop":
            stopCount += 1
            stoppedMessageId = FixtureProtocol.body(request)?["messageId"]?.stringValue
            status = nil
            let result = stopFindsNothing ? #"{"cancelled":0,"signalled":0}"# : #"{"cancelled":1,"signalled":0}"#
            return .init(data: Data(result.utf8))
        case "/api/chat/chat-a/stream":
            resumeCount += 1
            if failsStream { return .init(status: 502) }
            status = nil
            let chunks = [#"{"type":"start","messageId":"reply-a"}"#, #"{"type":"text-start","id":"t"}"#,
                #"{"type":"text-delta","id":"t","delta":"Final answer"}"#, #"{"type":"text-end","id":"t"}"#,
                #"{"type":"finish","finishReason":"stop"}"#, "[DONE]"]
            return .init(contentType: "text/event-stream", data: Data(chunks.map { "data: \($0)\n\n" }.joined().utf8))
        case "/api/chat/chat-a":
            snapshotCount += 1
            guard snapshotStatus == 200 else { return .init(status: snapshotStatus) }
            let user = UIMessage(id: "user-a", role: .user, parts: [.text(TextPart(text: "Ask the specialist"))])
            let reply = UIMessage(id: "reply-a", role: .assistant,
                parts: [.text(TextPart(text: status == nil ? "Final answer" : "Asking the specialist.", state: "done"))])
            var run = JSONValue.null
            if let status { run = .object(["id": "run-a", "status": .string(status), "segment": 1]) }
            let snapshot: JSONValue = .object([
                "conversationId": "chat-a",
                "target": .object(["kind": "bot", "id": "coordinator", "name": "Coordinator"]),
                "summary": .object(["id": "chat-a", "title": "Fixture chat", "source": .string(source)]),
                "run": run,
                "initialRows": .array([
                    .object(["id": "user-a", "parentId": .null, "message": user.toJSON()]),
                    .object(["id": "reply-a", "parentId": "user-a", "message": reply.toJSON()]),
                ]),
                "initialLeafId": "reply-a",
                "resume": .bool(status != nil),
            ])
            return .init(data: try! JSONEncoder().encode(snapshot))
        default:
            return .init()
        }
    }
}
