import Foundation
import Observation
import ImageIO
import UniformTypeIdentifiers
import CollectiveKit

struct ApprovalDecision: Hashable {
    var approved: Bool
    var reason: String?
}

struct ComposerAttachment: Identifiable, Hashable, Codable {
    let id: UUID
    var filename: String
    var mediaType: String
    var progress: Double
    var uploaded: UploadedFile?
    var errorText: String?
    var previewData: Data?

    var isUploading: Bool {
        return uploaded == nil && errorText == nil
    }

    var isImage: Bool {
        return mediaType.lowercased().hasPrefix("image/")
    }
}

/// State and actions for one conversation: snapshot loading, streaming, approvals and the composer.
@MainActor
@Observable
final class ChatModel {
    let app: AppModel
    let conversationId: String
    @ObservationIgnored private let sessionGeneration: UUID

    private var sessionClient: APIClient? {
        guard app.settingsAccess.generation == sessionGeneration, app.token != nil else { return nil }
        return app.api
    }

    private(set) var newChatTarget: TargetOption? = nil
    private(set) var isNew: Bool = false

    var title: String? = nil
    var target: TargetOption? = nil
    var source: String = "chat"
    var isGroup: Bool = false
    var isBotHome: Bool = false
    var isUnavailable: Bool = false
    var unavailableReason: String? = nil

    var messages: [UIMessage] = []
    var delegatedApprovals: [DelegatedApproval] = []
    var answeringDelegate = false
    var delegateApprovalError: String?

    func refreshDelegatedApprovals() async {
        guard !isNew, let api = sessionClient else { return }
        do {
            let fresh = try await api.delegatedApprovals(conversationId: conversationId)
            guard sessionClient === api, !Task.isCancelled else { return }
            delegatedApprovals = fresh
        } catch {
            guard sessionClient === api, !Task.isCancelled else { return }
            delegatedApprovals = []
        }
        if isReadOnly && !isStreaming { await load(showSpinner: false) }
    }

    func answerDelegate(_ request: DelegatedApproval, approved: Bool) async {
        guard !answeringDelegate, request.expiresAt > Date(), let api = sessionClient else { return }
        answeringDelegate = true
        delegateApprovalError = nil
        defer { answeringDelegate = false }
        do { try await api.answerDelegatedApproval(conversationId: conversationId, request: request, approved: approved) }
        catch { delegateApprovalError = error.localizedDescription }
        await refreshDelegatedApprovals()
    }

    func stopDelegate(_ request: DelegatedApproval) async {
        guard !answeringDelegate, let api = sessionClient else { return }
        answeringDelegate = true
        defer { answeringDelegate = false }
        do { try await api.stop(conversationId: request.conversationId, messageId: nil) }
        catch { delegateApprovalError = error.localizedDescription }
        await refreshDelegatedApprovals()
    }
    var isLoading: Bool = false
    var loadError: String? = nil
    private(set) var isRefreshingConversation = false
    var isStreaming: Bool = false
    var isStopping: Bool = false
    private(set) var hasDetachedReply = false
    /// Set while a detached reply waits for delegated tasks. The server closes its stream then, so there is
    /// nothing to reconnect to until the run continues.
    private(set) var waitingRun: RunInfo?
    private(set) var inlineError: String? = nil
    // Status reads recover transport errors, never server failures or confirmed rejections.
    private enum ErrorRecovery { case status, stopped, none }
    @ObservationIgnored private var errorRecovery = ErrorRecovery.none
    var alertMessage: String? = nil

    var commandResult: ChatCommandResult?
    var commandCatalog: ChatCommandCatalog?
    var commandError: String?
    var isExecutingCommand = false

    func dismissCommandResult() {
        commandResult = nil
    }

    var skills: [ChatSkill] = []
    @ObservationIgnored private var commandRevision = 0
    private var commandAttempt: PendingCommandAttempt? {
        get { conversationState.pendingCommand }
        set { conversationState.pendingCommand = newValue }
    }
    @ObservationIgnored private var commandTask: Task<Void, Never>?

    var commands: [ComposerCommand] {
        guard !isReadOnly && !isUnavailable else { return [] }
        return ComposerCommands.options(target: target, skills: skills, catalog: commandCatalog)
    }

    let conversationState: ConversationState
    var composerText: String {
        get { conversationState.text }
        set { conversationState.text = newValue }
    }
    var attachments: [ComposerAttachment] {
        get { conversationState.attachments }
        set { conversationState.attachments = newValue }
    }
    var draftPersistenceMessage: String? { conversationState.persistenceIssue?.message }
    var draftPersistenceRetryTitle: String {
        conversationState.persistenceIssue == .readFailed ? "Retry loading draft" : "Retry saving"
    }

    func retryDraftPersistence() {
        guard sessionClient != nil else { return }
        let wasUnreadable = conversationState.persistenceIssue == .readFailed
        guard conversationState.retryPersistence() else { return }
        if wasUnreadable {
            newChatTarget = conversationState.isEstablished ? nil : conversationState.newChatTarget
            isNew = newChatTarget != nil
            if let newChatTarget { target = newChatTarget }
        }
    }

    var approvalDecisions: [String: ApprovalDecision] = [:]
    var needsMessageStatusCheck: Bool {
        get { conversationState.requiresStatusCheck }
        set { conversationState.requiresStatusCheck = newValue }
    }
    private var pendingDraft: PendingChatSubmission? {
        get { conversationState.pendingSubmission }
        set { conversationState.pendingSubmission = newValue }
    }
    private(set) var isCheckingMessageStatus = false
    private var confirmedMissingSubmission = false
    private var unansweredGroupPrompt: UIMessage?
    @ObservationIgnored private var snapshotRequest = UUID()
    @ObservationIgnored private var submittedApproval = false

    /// Bumped whenever the view should scroll to the bottom.
    var scrollToken: Int = 0
    private(set) var scrollReason: ChatScrollReason = .initial

    @ObservationIgnored private var streamTask: Task<Void, Never>? = nil
    @ObservationIgnored private var streamingMessageId: String? = nil
    @ObservationIgnored private var autoResumeBudget: Int = 2
    @ObservationIgnored private var taskPoll: Task<Void, Never>?
    @ObservationIgnored var taskPollInterval: Duration = .seconds(2)
    @ObservationIgnored private var isActive: Bool = false
    #if os(iOS)
    @ObservationIgnored private var voiceStartTask: Task<Void, Never>?
    #endif
    @ObservationIgnored private var hasLoaded: Bool = false
    @ObservationIgnored private var streamGeneration = UUID()
    @ObservationIgnored private var stopRequestedFor: String?

    init(app: AppModel, conversationId: String, newChatTarget: TargetOption?) {
        self.app = app
        self.sessionGeneration = app.settingsAccess.generation
        self.conversationId = conversationId
        self.conversationState = app.conversationStates.state(for: conversationId)
        self.newChatTarget = conversationState.isEstablished ? nil : (newChatTarget ?? conversationState.newChatTarget)
        self.isNew = self.newChatTarget != nil
        self.target = self.newChatTarget
        self.isUnavailable = self.newChatTarget?.hermesTeam == true
        if !conversationState.isEstablished, let newChatTarget, conversationState.newChatTarget != newChatTarget {
            conversationState.newChatTarget = newChatTarget
        }
        if self.newChatTarget?.hermesTeam == true {
            self.unavailableReason = "Hermes Team Bots are available in the web app. Use it for private chat, Admin mode and reviewing team updates."
        }
    }

    // MARK: - Derived state

    var isReadOnly: Bool {
        return source == "delegation"
    }

    var displayTitle: String {
        if let title, !title.isEmpty {
            return title
        }
        if isNew {
            return target?.name ?? "New chat"
        }
        return target?.name ?? "Chat"
    }

    var assistantName: String {
        return target?.name ?? "Assistant"
    }

    var assistantIcon: String? {
        if let icon = target?.icon {
            return icon
        }
        return target?.kind == "app" ? "✨" : nil
    }

    var usesBubbles: Bool { target?.kind == "bot" || isGroup }

    var avatarActivity: BotActivity {
        if isUnavailable { return .unavailable }
        if messages.contains(where: { !$0.pendingApprovals.isEmpty }) { return .approval }
        if isStreaming || hasDetachedReply { return .working }
        if inlineError != nil { return .attention }
        return .idle
    }

    var statusLabel: String {
        switch avatarActivity {
        case .working:
            if isWaitingForTasks { return "Waiting for delegated tasks" }
            return hasDetachedReply ? "Reply still running" : "Working…"
        case .approval: return "Waiting for your approval"
        case .attention: return "Needs attention"
        case .unavailable: return "Unavailable"
        case .idle: return target?.label ?? "Ready"
        }
    }

    var isWaitingForTasks: Bool { waitingRun != nil }

    /// A waiting reply has no stream, but Stop still cancels it and its tasks on the server.
    var canStop: Bool { isStreaming || isWaitingForTasks }

    var hasComposerContent: Bool {
        let hasText = !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasFiles = attachments.contains(where: { $0.uploaded != nil })
        return hasText || hasFiles
    }

    var isUploading: Bool {
        return attachments.contains(where: { $0.isUploading })
    }

    var canSend: Bool {
        return canSubmit && hasComposerContent
    }

    private var hasFailedAttachment: Bool { attachments.contains(where: { $0.errorText != nil }) }

    /// Everything a send needs apart from its content, which a starter brings itself.
    private var canSubmit: Bool {
        return sessionClient != nil && conversationState.persistenceIssue == nil && !needsMessageStatusCheck && !hasDetachedReply && !isStreaming && !isExecutingCommand && !isLoading && loadError == nil && target != nil && !isReadOnly && !isUnavailable && !isUploading && !hasFailedAttachment
    }

    var canRegenerate: Bool {
        // An app confirmation follows another assistant reply. Skipping back to the
        // original prompt could repeat a tool action the user already completed.
        guard lastAssistantMessageId != nil, messages.dropLast().last?.role == .user else { return false }
        return sessionClient != nil && conversationState.persistenceIssue == nil && !needsMessageStatusCheck && !hasDetachedReply && !isStreaming && !isStopping && !isExecutingCommand && !isLoading && loadError == nil && !isReadOnly && !isUnavailable
    }

    var canRefreshConversation: Bool {
        sessionClient != nil && !isLoading && !isStreaming && !isExecutingCommand && !isCheckingMessageStatus && !isRefreshingConversation
    }

    /// A read-only recovery action. Never resends a draft or repeats a tool action.
    func refreshConversation() async {
        guard canRefreshConversation else { return }
        isRefreshingConversation = true
        defer { isRefreshingConversation = false }
        await load(showSpinner: true)
    }

    func dismissReplyError() {
        guard !needsMessageStatusCheck, !hasDetachedReply, !isStreaming else { return }
        inlineError = nil
        errorRecovery = .none
    }

    /// Inspect Hermes without submitting the composer or bypassing message admission guards.
    var canCheckHermesStatus: Bool {
        target?.hermes == true && !isReadOnly && !isUnavailable && !isExecutingCommand && sessionClient != nil
    }

    func checkHermesStatus() {
        guard canCheckHermesStatus else { return }
        isExecutingCommand = true
        commandTask = Task { await executeCommand("/status", preservesDraft: true) }
    }

    var canRetryOriginalMessage: Bool {
        let canRetryMissing = needsMessageStatusCheck && confirmedMissingSubmission && pendingDraft != nil
        return sessionClient != nil && conversationState.persistenceIssue == nil && (canRetryMissing || hasUnansweredGroupPrompt) && !isCheckingMessageStatus && !isStreaming && !isExecutingCommand && !isLoading && !isReadOnly && !isUnavailable
    }

    var hasUnansweredGroupPrompt: Bool {
        guard let prompt = unansweredGroupPrompt else { return false }
        return pendingDraft == nil || pendingDraft?.messageId == prompt.id
    }

    var retryOriginalMessageTitle: String {
        hasUnansweredGroupPrompt ? String(localized: "Retry group reply") : String(localized: "Retry original message")
    }

    var showsTypingIndicator: Bool {
        guard isStreaming else { return false }
        guard let last = messages.last else { return true }
        if last.role == .assistant {
            return !last.hasVisibleContent
        }
        return true
    }

    var lastAssistantMessageId: String? {
        guard let last = messages.last, last.role == .assistant else { return nil }
        return last.id
    }

    var canAnswerApprovals: Bool {
        return sessionClient != nil && !needsMessageStatusCheck && !isStreaming && !isReadOnly && !isUnavailable
    }

    // MARK: - Lifecycle

    func activate() async {
        isActive = true
        if needsMessageStatusCheck {
            hasLoaded = true
            await checkMessageStatus()
        } else if !hasLoaded {
            hasLoaded = true
            await load(showSpinner: true)
        } else if !isStreaming {
            await load(showSpinner: false)
        }
        // A failed refresh leaves the known wait in place; keep watching it.
        if isWaitingForTasks { pollWaitingTasks() }
        await loadCommandCatalog()
        #if DEBUG
        await runDemoSendIfNeeded()
        #endif
    }

    #if DEBUG
    /// `--demo-send "<text>"`: types and sends a message in the chat opened with `--demo-open`.
    private func runDemoSendIfNeeded() async {
        guard DemoMode.isEnabled,
              app.isDemoSession,
              let text = DemoMode.sendText,
              DemoMode.openConversationId == conversationId,
              !DemoRuntime.sendConsumed
        else {
            return
        }
        DemoRuntime.sendConsumed = true
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        for character in text {
            if Task.isCancelled {
                return
            }
            composerText.append(character)
            try? await Task.sleep(nanoseconds: 35_000_000)
        }
        try? await Task.sleep(nanoseconds: 400_000_000)
        send()
    }
    #endif

    #if os(iOS)
    func startVoice() {
        guard let api = sessionClient, !isLoading, !isStreaming, !isUnavailable, !isReadOnly, !isGroup, target != nil else { return }
        guard voiceStartTask == nil else { return }
        if let voice = app.voice {
            if voice.conversationId == conversationId && (voice.status == "connecting" || voice.status == "connected") {
                voice.expanded = true; return
            }
            guard !voice.saving, !voice.unsaved, voice.status != "ending" else {
                alertMessage = String(localized: "Finish saving the previous voice conversation before starting this one.")
                return
            }
            if voice.active {
                // Starting voice in another chat ends capture and saves the prior session first.
                voiceStartTask = Task { [weak self] in
                    await voice.end()
                    guard let self else { return }
                    defer { self.voiceStartTask = nil }
                    guard !Task.isCancelled, self.app.voice?.id == voice.id else { return }
                    guard !voice.saving, !voice.unsaved else {
                        self.alertMessage = String(localized: "Your previous speech needs saving. Open its voice screen and retry saving before starting again.")
                        return
                    }
                    voice.dismiss()
                    guard self.app.voice == nil else { return }
                    self.startVoiceAfterTransition(api: api)
                }
                return
            }
            voice.dismiss()
            guard app.voice == nil else { return }
        }
        app.voice = VoiceSessionModel(chat: self, api: api)
    }

    private func startVoiceAfterTransition(api: APIClient) {
        guard sessionClient === api, app.phase == .main,
              !isLoading, !isStreaming, !isUnavailable, !isReadOnly, !isGroup, target != nil else { return }
        app.voice = VoiceSessionModel(chat: self, api: api)
    }

    func refreshAfterVoice() async {
        guard !isStreaming, let api = sessionClient else { return }
        let generation = streamGeneration
        do {
            let snapshot = try await api.snapshot(conversationId: conversationId)
            guard sessionClient === api, generation == streamGeneration, !isStreaming else { return }
            isNew = false
            apply(snapshot)
            if snapshot.resume && isActive && !conversationState.preventsResume(in: messages) { resume() }
        } catch { /* Voice retains its own save/retry notice. */ }
    }

    #endif

    func deactivate() {
        isActive = false
        #if os(iOS)
        voiceStartTask?.cancel()
        #endif
        snapshotRequest = UUID()
        isLoading = false
        stopTaskPolling()
        commandTask?.cancel()
        if isStreaming {
            // The server keeps generating; the reply is resumed when the chat is opened again.
            streamGeneration = UUID()
            streamTask?.cancel()
            streamTask = nil
            isStreaming = false
            isStopping = false
            streamingMessageId = nil
        }
        conversationState.flush()
    }

    func load(showSpinner: Bool) async {
        if needsMessageStatusCheck {
            await checkMessageStatus()
            return
        }
        guard !isNew, !isStreaming, !isCheckingMessageStatus, let api = sessionClient else { return }
        let request = UUID()
        snapshotRequest = request
        let generation = streamGeneration
        defer { if snapshotRequest == request { isLoading = false } }
        if showSpinner && messages.isEmpty {
            isLoading = true
        }
        do {
            let snapshot = try await api.snapshot(conversationId: conversationId)
            guard snapshotRequest == request, streamGeneration == generation, app.api === api, !Task.isCancelled else { return }
            apply(snapshot)
            recoverInlineError(snapshot)
            resumeAutomatically()
        } catch {
            guard snapshotRequest == request, streamGeneration == generation, app.api === api, !Task.isCancelled else { return }
            if !error.isUnauthorized && !error.isCancellation {
                if messages.isEmpty { loadError = error.localizedDescription }
                else { showInlineError("Couldn't refresh this conversation. \(error.localizedDescription)", recovery: .status) }
            }
        }
    }

    private func resumeAutomatically() {
        guard hasDetachedReply, !isWaitingForTasks, isActive, !isStreaming, autoResumeBudget > 0 else { return }
        autoResumeBudget -= 1
        resume()
    }

    /// Watches the saved run while it waits for delegated tasks. Read-only task chats are already
    /// reloaded by `refreshDelegatedApprovals()`.
    private func pollWaitingTasks() {
        guard isActive, !isReadOnly, taskPoll == nil else { return }
        let interval = taskPollInterval
        taskPoll = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: interval) } catch { return }
                guard !Task.isCancelled, let self else { return }
                await self.refreshWaitingTasks()
            }
        }
    }

    private func stopTaskPolling() {
        taskPoll?.cancel()
        taskPoll = nil
    }

    private func refreshWaitingTasks() async {
        guard let api = sessionClient else {
            stopTaskPolling()
            return
        }
        guard isWaitingForTasks, !isStreaming, !isStopping, !needsMessageStatusCheck, !isCheckingMessageStatus else { return }
        // Yield to any other snapshot, stream or Stop that starts during this read.
        let request = snapshotRequest
        let generation = streamGeneration
        // The next poll retries a failed read.
        guard let snapshot = try? await api.snapshot(conversationId: conversationId),
              sessionClient === api, snapshotRequest == request, streamGeneration == generation,
              !isStopping, !Task.isCancelled else { return }
        recoverInlineError(snapshot)
        guard snapshot.waitingRun != waitingRun else { return }
        apply(snapshot)
        if hasDetachedReply {
            resumeAutomatically()
        } else {
            // Applying the final reply cancelled this poll, so the shell needs its own task.
            Task { await app.refreshShell() }
        }
    }

    private func showInlineError(_ text: String, recovery: ErrorRecovery = .none) {
        // A later connection failure must not replace a genuine run failure or rejection.
        if recovery == .status, inlineError != nil, errorRecovery == .none { return }
        inlineError = text
        errorRecovery = recovery
    }

    private func recoverInlineError(_ snapshot: ConversationSnapshot) {
        if errorRecovery == .status || (errorRecovery == .stopped && !snapshot.resume) {
            inlineError = nil
            errorRecovery = .none
        }
    }

    private func apply(_ incoming: ConversationSnapshot) {
        var snapshot = incoming
        loadError = nil
        isNew = false
        conversationState.isEstablished = true
        conversationState.newChatTarget = nil
        if let summary = snapshot.summary {
            title = summary.title
            source = summary.source
            isGroup = summary.isGroup
            isBotHome = summary.isBotHome
        }
        if let snapshotTarget = snapshot.target {
            target = snapshotTarget
        }
        skills = snapshot.skills
        isUnavailable = snapshot.unavailable || target?.hermesTeam == true
        unavailableReason = target?.hermesTeam == true
            ? "Hermes Team Bots are available in the web app. Use it for private chat, Admin mode and reviewing team updates."
            : snapshot.unavailableReason
        guard !isStreaming else { return }
        unansweredGroupPrompt = nil
        if isGroup, !snapshot.resume, snapshot.run == nil, let leaf = snapshot.initialLeafId,
           let prompt = snapshot.initialRows.first(where: { $0.id == leaf && $0.message.role == .user }) {
            if let reply = snapshot.initialRows.last(where: { $0.parentId == leaf && $0.message.role == .assistant }) {
                snapshot.initialLeafId = reply.id
            } else if !conversationState.stoppedReplies.contains(where: { $0.parentId == leaf }) {
                unansweredGroupPrompt = prompt.message
            }
        }
        let isFirstTranscript = messages.isEmpty
        messages = conversationState.reconcileStoppedReplies(in: snapshot.displayedThread())
        hasDetachedReply = snapshot.resume && !conversationState.preventsResume(in: messages)
        waitingRun = hasDetachedReply ? snapshot.waitingRun : nil
        if isWaitingForTasks {
            // The next segment is new work, not another attempt at the stream that just ended.
            autoResumeBudget = 2
            pollWaitingTasks()
        } else {
            stopTaskPolling()
        }
        // Decisions are transient UI state; the server snapshot owns approval status.
        approvalDecisions = [:]
        requestScroll(isFirstTranscript ? .initial : .content)
    }

    private func loadCommandCatalog() async {
        guard target?.hermes == true, let api = sessionClient else { return }
        do {
            var query = [URLQueryItem(name: "conversationId", value: conversationId)]
            if let target { query.append(URLQueryItem(name: target.kind == "bot" ? "botId" : "appId", value: target.id)) }
            let catalog = try await api.get("/api/chat/commands", query: query, as: ChatCommandCatalog.self)
            guard sessionClient === api, !Task.isCancelled else { return }
            commandCatalog = catalog
            commandRevision = max(commandRevision, catalog.revision ?? 0)
        } catch { /* Basic controls remain available if optional discovery fails. */ }
    }

    private func executeCommand(_ text: String, preservesDraft: Bool = false) async {
        defer {
            isExecutingCommand = false
            commandTask = nil
            requestScroll(.content)
        }
        guard let api = sessionClient, let target else { return }
        let isFreshCommand = text.range(of: #"^/(?:hermes\s+|portal\s+)?(?:new|reset)$"#,
            options: [.regularExpression, .caseInsensitive]) != nil
        if isFreshCommand && commandAttempt == nil {
            commandAttempt = PendingCommandAttempt(text: text, nextId: IDGenerator.make())
        }
        let freshAttemptId = isFreshCommand ? commandAttempt?.nextId : nil
        // /new and /reset must retain the same destination after an uncertain response.
        guard conversationState.flush() else { return }
        let originalDraft = composerText
        var body: [String: JSONValue] = [
            "conversationId": .string(conversationId), "text": .string(text),
            "revision": .number(Double(commandRevision)),
            "newConversationId": .string(freshAttemptId ?? IDGenerator.make()),
            target.kind == "bot" ? "botId" : "appId": .string(target.id),
        ]
        if let id = messages.last?.id { body["messageId"] = .string(id) }
        commandError = nil
        requestScroll(.content)
        do {
            let result = try await api.send("/api/chat/commands", method: "POST", body: .object(body), as: ChatCommandResult.self)
            guard sessionClient === api, !Task.isCancelled else { return }
            commandResult = result
            requestScroll(.content)
            commandRevision = max(commandRevision, result.revision ?? 0)
            if let freshAttemptId, commandAttempt?.nextId == freshAttemptId { commandAttempt = nil }
            if !preservesDraft && composerText == originalDraft { composerText = "" }
            conversationState.flush()
            if result.conversationId != nil {
                isNew = false
                conversationState.isEstablished = true
                conversationState.newChatTarget = nil
            }
            if let destination = result.destinationConversationId {
                app.openConversation(destination)
            } else if result.refresh == true {
                streamTask?.cancel()
                await load(showSpinner: false)
            }
            await app.refreshShell()
            await loadCommandCatalog()
        } catch {
            guard sessionClient === api else { return }
            if !error.isCancellation && !error.isUnauthorized {
                let command = text.lowercased()
                commandError = command == "/yolo" || command == "/hermes yolo"
                    ? "\(error.localizedDescription) Your draft has been kept. Check /yolo status before choosing /yolo on or /yolo off."
                    : "\(error.localizedDescription) Your draft has been kept."
                requestScroll(.content)
            }
            await loadCommandCatalog()
        }
    }

    // MARK: - Sending

    func send() {
        guard canSend else { return }
        submit(composerText, isStarter: false)
    }

    /// Sends a conversation starter without touching the typed draft.
    func sendStarter(_ text: String) {
        if isUploading {
            alertMessage = "Wait for your files to finish uploading, then try again."
            return
        }
        if hasFailedAttachment {
            alertMessage = "Remove the file that couldn't be uploaded, then try again."
            return
        }
        guard canSubmit else { return }
        submit(text, isStarter: true)
    }

    private func submit(_ source: String, isStarter: Bool) {
        guard let api = sessionClient else { return }
        let draft = source.trimmingCharacters(in: .whitespacesAndNewlines)
        if ComposerCommands.isControl(draft, target: target) {
            guard attachments.isEmpty else {
                commandError = "Remove attachments before running a command. Your draft and files have been kept."
                return
            }
            isExecutingCommand = true
            commandTask = Task { await executeCommand(draft, preservesDraft: isStarter) }
            return
        }
        let text = ComposerCommands.messageText(draft, target: target)
        var parts: [MessagePart] = []
        if !text.isEmpty {
            parts.append(.text(TextPart(text: text)))
        }
        for attachment in attachments {
            if let file = attachment.uploaded {
                parts.append(.file(FilePart(mediaType: file.mediaType, filename: file.filename, url: file.url)))
            }
        }
        guard !parts.isEmpty else { return }

        let message = UIMessage(id: IDGenerator.make(), role: .user, parts: parts)
        var body: [String: JSONValue] = [
            "conversationId": .string(conversationId),
            "message": message.toJSON(),
        ]
        if draft.hasPrefix("//"), target?.kind == "bot" || target?.hermes == true {
            body["literalSlash"] = .bool(true)
        }
        if let parentId = messages.last?.id {
            body["parentId"] = .string(parentId)
        } else {
            body["parentId"] = .null
        }
        if isNew, let newTarget = newChatTarget {
            if newTarget.kind == "bot" {
                body["botId"] = .string(newTarget.id)
            } else if newTarget.kind == "app" {
                body["appId"] = .string(newTarget.id)
            }
        }

        // `text` is what a rejected send returns to the composer; a starter never came from it.
        let pending = PendingChatSubmission(messageId: message.id, text: isStarter ? "" : source, attachments: attachments, body: .object(body))
        pendingDraft = pending
        needsMessageStatusCheck = true
        if !isStarter { composerText = "" }
        attachments = []
        // One atomic snapshot holds the immutable request and an empty next composer.
        // Otherwise a relaunch between this save and the later stream flush could
        // restore the submitted draft/files as a second ready-to-send message.
        // All staging is synchronous on MainActor; a failed save restores the UI
        // before returning, and no network stream has been constructed yet.
        guard conversationState.flush() else {
            if !isStarter { composerText = pending.text }
            attachments = pending.attachments
            pendingDraft = nil
            needsMessageStatusCheck = false
            return
        }
        messages.append(message)
        inlineError = nil
        autoResumeBudget = 2
        requestScroll(.sent)

        startStream(api.streamChat(body: .object(body)), reducer: UIMessageStreamReducer(messageId: IDGenerator.make()), existingMessageId: nil)
    }

    /// Regenerate only the latest reply to its direct user prompt.
    func regenerate(assistantMessageId: String) {
        guard canRegenerate, assistantMessageId == lastAssistantMessageId,
              let userMessageId = messages.dropLast().last?.id, let api = sessionClient else { return }
        needsMessageStatusCheck = true
        guard conversationState.flush() else {
            needsMessageStatusCheck = false
            return
        }
        conversationState.stoppedReplies.removeAll { $0.parentId == userMessageId }
        messages.removeLast()
        inlineError = nil
        autoResumeBudget = 2
        requestScroll(.sent)
        let body: JSONValue = .object([
            "conversationId": .string(conversationId),
            "regenerate": .bool(true),
            "parentId": .string(userMessageId),
        ])
        startStream(api.streamChat(body: body), reducer: UIMessageStreamReducer(messageId: IDGenerator.make()), existingMessageId: nil)
    }

    /// Re-attaches to a reply that is still running on the server.
    func resume() {
        guard !isStreaming, !needsMessageStatusCheck, hasDetachedReply, !isWaitingForTasks, let api = sessionClient else { return }
        startStream(api.resumeStream(conversationId: conversationId), reducer: UIMessageStreamReducer(messageId: IDGenerator.make()), existingMessageId: nil, resuming: true)
    }

    func retryOriginalMessage() {
        guard canRetryOriginalMessage else { return }
        if hasUnansweredGroupPrompt, let promptId = unansweredGroupPrompt?.id {
            Task {
                // Another client may already have saved the answer. A fresh snapshot also
                // verifies the selected branch before the server checks its recovery lease.
                await checkMessageStatus()
                guard isActive, canRetryOriginalMessage, let prompt = unansweredGroupPrompt, prompt.id == promptId else { return }
                let pending = pendingDraft ?? PendingChatSubmission(messageId: prompt.id, text: "", attachments: [],
                    body: .object(["conversationId": .string(conversationId), "message": prompt.toJSON()]))
                retrySubmission(pending, recoverGroupReply: true)
            }
        } else if let pending = pendingDraft {
            retrySubmission(pending, recoverGroupReply: false)
        }
    }

    private func retrySubmission(_ original: PendingChatSubmission, recoverGroupReply: Bool) {
        guard let api = sessionClient, var body = original.body.objectValue else { return }
        var pending = original
        if recoverGroupReply { body["recoverGroupReply"] = .bool(true) }
        pending.wasRetried = true
        pendingDraft = pending
        guard conversationState.flush() else { return }
        inlineError = nil
        if !messages.contains(where: { $0.id == pending.messageId }),
           let raw = pending.body["message"], let data = try? JSONEncoder().encode(raw),
           let message = try? JSONDecoder().decode(UIMessage.self, from: data) {
            messages.append(message)
        }
        startStream(api.streamChat(body: .object(body)), reducer: UIMessageStreamReducer(messageId: IDGenerator.make()), existingMessageId: nil)
    }

    func stop() {
        guard sessionClient != nil, canStop, !isStopping else { return }
        let wasWaiting = isWaitingForTasks
        isStopping = true
        let answeredId = answeredUserMessageId()
        let hadReplyIdentity = streamingMessageId != nil
        let stopsGroupRequest = isGroup
        stopRequestedFor = answeredId
        let task = streamTask
        let generation = streamGeneration
        let operation = UUID()
        conversationState.stopOperation = operation
        let replyId = streamingMessageId ?? (wasWaiting ? lastAssistantMessageId : nil) ?? "stopped-" + IDGenerator.make()
        let api = sessionClient
        let id = conversationId
        Task {
            if let api {
                do {
                    let result = try await api.stop(conversationId: id, messageId: answeredId)
                    guard self.sessionClient === api, self.conversationState.stopOperation == operation else { return }
                    // Group Stop closes its request; direct replies need a real Stop
                    // outcome and acceptance evidence. Positive conversation-level counts
                    // can belong to another run while this submission is still admitting.
                    guard stopsGroupRequest || (result.didRequestStop &&
                        (hadReplyIdentity || self.pendingDraft?.messageId != answeredId)) else {
                        throw APIError.invalidResponse
                    }
                    self.conversationState.stopOperation = nil
                    if let answeredId, self.isStreaming || wasWaiting || generation != self.streamGeneration {
                        self.conversationState.markStopped(messageId: replyId, parentId: answeredId)
                        self.messages = self.conversationState.reconcileStoppedReplies(in: self.messages)
                    }
                    self.isNew = false
                    self.conversationState.isEstablished = true
                    self.conversationState.newChatTarget = nil
                    if self.pendingDraft?.messageId == answeredId { self.pendingDraft = nil }
                    self.needsMessageStatusCheck = false
                    self.hasDetachedReply = false
                    self.waitingRun = nil
                    self.stopTaskPolling()
                    self.conversationState.flush()
                } catch {
                    if self.conversationState.stopOperation == operation { self.conversationState.stopOperation = nil }
                    guard generation == self.streamGeneration else { return }
                    if !error.isUnauthorized {
                        self.showInlineError("Couldn't confirm that the server stopped the reply. Reopen this chat to check its status.", recovery: .stopped)
                    }
                }
            }
            guard generation == self.streamGeneration else { return }
            task?.cancel()
            self.isStopping = false
            self.stopRequestedFor = nil
            // No stream ends here, so read the outcome. The tasks may also have finished before Stop arrived.
            guard wasWaiting, self.isActive else { return }
            await self.load(showSpinner: false)
            await self.app.refreshShell()
        }
    }

    // MARK: - Tool approvals

    func decision(for approvalId: String) -> ApprovalDecision? {
        return approvalDecisions[approvalId]
    }

    /// Records a decision; once every pending approval in the message has one, sends them together.
    func decide(approvalId: String, approved: Bool, reason: String?, messageId: String) {
        guard canAnswerApprovals else { return }
        approvalDecisions[approvalId] = ApprovalDecision(approved: approved, reason: reason)
        guard let index = messages.firstIndex(where: { $0.id == messageId }) else { return }
        var message = messages[index]
        let pending = message.pendingApprovals
        guard !pending.isEmpty else { return }
        for tool in pending {
            guard let approval = tool.approval, approvalDecisions[approval.id] != nil else {
                return
            }
        }
        guard let api = sessionClient else { return }

        var answeredParts: [JSONValue] = []
        for partIndex in message.parts.indices {
            guard case .tool(var tool) = message.parts[partIndex],
                  tool.state == "approval-requested",
                  let approval = tool.approval,
                  let choice = approvalDecisions[approval.id]
            else {
                continue
            }
            let answer = ToolApproval(id: approval.id, approved: choice.approved, reason: choice.reason)
            tool.state = "approval-responded"
            tool.approval = answer
            message.parts[partIndex] = .tool(tool)

            var object: [String: JSONValue] = [
                "type": .string(tool.type),
                "toolCallId": .string(tool.toolCallId),
                "state": .string("approval-responded"),
                "approval": answer.toJSON(),
            ]
            if tool.isDynamic {
                object["toolName"] = .string(tool.toolName)
            }
            answeredParts.append(.object(object))
        }
        messages[index] = message
        submittedApproval = true
        inlineError = nil

        let body: JSONValue = .object([
            "conversationId": .string(conversationId),
            "message": .object([
                "id": .string(message.id),
                "role": .string("assistant"),
                "parts": .array(answeredParts),
            ]),
        ])
        startStream(api.streamChat(body: body), reducer: UIMessageStreamReducer(continuing: message), existingMessageId: message.id)
    }

    // MARK: - Streaming

    private func startStream(
        _ stream: AsyncThrowingStream<UIMessageChunk, Error>,
        reducer initialReducer: UIMessageStreamReducer,
        existingMessageId: String?,
        resuming: Bool = false
    ) {
        streamTask?.cancel()
        let generation = UUID()
        streamGeneration = generation
        if !resuming { conversationState.stopOperation = nil }
        snapshotRequest = UUID()
        isLoading = false
        needsMessageStatusCheck = true
        confirmedMissingSubmission = false
        unansweredGroupPrompt = nil
        conversationState.flush()
        stopRequestedFor = nil
        isStopping = false
        isStreaming = true
        hasDetachedReply = false
        waitingRun = nil
        stopTaskPolling()
        #if os(iOS)
        app.liveActivities.observe(conversationId: conversationId, replace: true)
        #endif
        streamingMessageId = existingMessageId
        streamTask = Task { [weak self] in
            var reducer = initialReducer
            var failure: Error? = nil
            do {
                for try await chunk in stream {
                    guard let self, self.streamGeneration == generation else { return }
                    let events = reducer.apply(chunk)
                    guard self.sessionClient != nil else { return }
                    self.receive(reducer.message, events: events)
                }
            } catch {
                failure = error
            }
            guard let self, self.sessionClient != nil, self.streamGeneration == generation else { return }
            await self.streamDidEnd(error: failure, generation: generation)
        }
    }

    private func receive(_ message: UIMessage, events: [StreamEvent]) {
        if isNew {
            // The server has accepted the first message, so the conversation now exists.
            isNew = false
        }
        if let currentId = streamingMessageId, let index = messages.firstIndex(where: { $0.id == currentId }) {
            messages[index] = message
        } else if let index = messages.firstIndex(where: { $0.id == message.id }) {
            messages[index] = message
        } else {
            messages.append(message)
        }
        streamingMessageId = message.id
        requestScroll(.content)

        for event in events {
            switch event {
            case .title(let newTitle):
                title = newTitle
            case .notice(let notice):
                app.showBanner(notice)
            case .error(let errorText):
                showInlineError(errorText)
            case .started:
                #if os(iOS)
                app.liveActivities.observe(conversationId: conversationId, replace: true)
                #else
                break
                #endif
            case .aborted:
                // An abort is a terminal stream event, never the normal finishReason "stop".
                if let parentId = stopRequestedFor { markStopped(parentId: parentId) }
            case .data, .finished:
                break
            }
        }
    }

    private func requestScroll(_ reason: ChatScrollReason) {
        scrollReason = reason
        scrollToken += 1
    }

    private func markStopped(parentId: String) {
        let id = streamingMessageId ?? "stopped-" + IDGenerator.make()
        conversationState.markStopped(messageId: id, parentId: parentId)
        messages = conversationState.reconcileStoppedReplies(in: messages)
    }

    private func streamDidEnd(error: Error?, generation: UUID) async {
        isStreaming = false
        streamTask = nil
        streamingMessageId = nil

        if let error, !error.isCancellation, !error.isUnauthorized {
            showInlineError(error.localizedDescription, recovery: .status)
            if let apiError = error as? APIError,
               case .server(_, _, let unsavedMessageId) = apiError,
               unsavedMessageId == pendingDraft?.messageId, unsavedMessageId != nil,
               pendingDraft?.wasRetried == false {
                restorePendingDraft()
                needsMessageStatusCheck = false
                showInlineError(error.localizedDescription)
            }
        }

        // EOF and cancellation do not prove that admission finished. Keep the immutable
        // submission until a snapshot confirms it or the original response rejects it.
        if needsMessageStatusCheck {
            await checkMessageStatus()
        } else if !isNew {
            await load(showSpinner: false)
        }
        guard streamGeneration == generation else { return }
        await app.refreshShell()
    }

    func checkMessageStatus() async {
        guard !isCheckingMessageStatus, !isStreaming, let api = sessionClient else { return }
        let request = UUID()
        snapshotRequest = request
        let generation = streamGeneration
        let pendingId = pendingDraft?.messageId
        var needsReplacementSnapshot = false
        isCheckingMessageStatus = true
        needsMessageStatusCheck = true
        confirmedMissingSubmission = false
        unansweredGroupPrompt = nil
        defer {
            isCheckingMessageStatus = false
            conversationState.flush()
            if isActive && !isStreaming {
                if needsReplacementSnapshot {
                    // Another view may have received a confirmed Stop while this read
                    // was in flight. Read again rather than leaving the reopened view blank.
                    Task { await self.checkMessageStatus() }
                } else if snapshotRequest != request && needsMessageStatusCheck {
                    Task { await self.checkMessageStatus() }
                }
            }
        }
        do {
            let snapshot = try await api.snapshot(conversationId: conversationId)
            guard snapshotRequest == request, streamGeneration == generation, app.api === api, !Task.isCancelled else { return }
            guard pendingDraft?.messageId == pendingId else {
                needsReplacementSnapshot = true
                return
            }
            isNew = false
            apply(snapshot)
            if let pendingId, !snapshot.initialRows.contains(where: { $0.id == pendingId }) {
                // The original POST may still be admitting. A missing row is not rejection.
                confirmedMissingSubmission = true
                showInlineError("The server hasn't confirmed your message yet. Check again, or retry the original message safely.", recovery: .status)
                return
            }
            pendingDraft = nil
            submittedApproval = false
            needsMessageStatusCheck = false
            recoverInlineError(snapshot)
            resumeAutomatically()
        } catch {
            guard snapshotRequest == request, streamGeneration == generation, app.api === api, !Task.isCancelled else { return }
            guard pendingDraft?.messageId == pendingId else {
                needsReplacementSnapshot = true
                return
            }
            if (error as? APIError)?.statusCode == 404, pendingDraft != nil {
                confirmedMissingSubmission = true
                showInlineError("The server hasn't confirmed your message yet. Check again, or retry the original message safely.", recovery: .status)
            } else if !error.isUnauthorized && !error.isCancellation {
                showInlineError("Couldn't confirm the message status. Check again before sending another message.", recovery: .status)
            } else {
                return
            }
        }
    }

    private func restorePendingDraft() {
        guard let pending = pendingDraft else { return }
        messages.removeAll { $0.id == pending.messageId }
        // Preserve anything the user typed while the request was in flight.
        composerText = [pending.text, composerText].filter { !$0.isEmpty }.joined(separator: "\n\n")
        attachments = pending.attachments + attachments
        pendingDraft = nil
        conversationState.flush()
    }

    private func answeredUserMessageId() -> String? {
        if let currentId = streamingMessageId, let index = messages.firstIndex(where: { $0.id == currentId }) {
            return messages[..<index].last(where: { $0.role == .user })?.id
        }
        return messages.last(where: { $0.role == .user })?.id
    }

    // MARK: - Attachments

    func addAttachment(data: Data, filename: String, mediaType: String) {
        guard let api = sessionClient else { return }
        guard data.count <= Multipart.maximumFileBytes else {
            app.showBanner(AttachmentSizeError.tooLarge.localizedDescription, isError: true)
            return
        }
        let attachment = ComposerAttachment(
            id: UUID(),
            filename: filename,
            mediaType: mediaType,
            progress: 0,
            uploaded: nil,
            errorText: nil,
            previewData: mediaType.lowercased().hasPrefix("image/") ? data : nil
        )
        attachments.append(attachment)
        let attachmentId = attachment.id
        Task {
            do {
                let file = try await api.upload(data: data, filename: filename, mimeType: mediaType) { fraction in
                    Task { @MainActor in
                        self.updateProgress(attachmentId, fraction: fraction)
                    }
                }
                self.finishUpload(attachmentId, file: file, errorText: nil)
            } catch {
                let message = error.isUnauthorized ? "Not signed in" : error.localizedDescription
                self.finishUpload(attachmentId, file: nil, errorText: message)
            }
        }
    }

    func importFile(at url: URL) {
        guard let api = sessionClient else { return }
        let id = UUID()
        let mediaType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        attachments.append(ComposerAttachment(id: id, filename: url.lastPathComponent, mediaType: mediaType,
            progress: 0, uploaded: nil, errorText: nil, previewData: nil))
        let scoped = url.startAccessingSecurityScopedResource()
        Task {
            do {
                let (body, preview) = try await Task.detached(priority: .userInitiated) {
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    let body = try Multipart.prepare(fileAt: url, mimeType: mediaType)
                    let preview = mediaType.hasPrefix("image/") ? attachmentThumbnail(at: url) : nil
                    return (body, preview)
                }.value
                defer { body.remove() }
                guard sessionClient === api, let index = attachments.firstIndex(where: { $0.id == id }) else { return }
                attachments[index].previewData = preview
                let file = try await api.upload(prepared: body) { fraction in
                    Task { @MainActor in self.updateProgress(id, fraction: fraction) }
                }
                finishUpload(id, file: file, errorText: nil)
            } catch {
                guard sessionClient === api else { return }
                finishUpload(id, file: nil, errorText: error.localizedDescription)
            }
        }
    }

    func removeAttachment(id: UUID) {
        attachments.removeAll(where: { $0.id == id })
    }

    private func updateProgress(_ id: UUID, fraction: Double) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        attachments[index].progress = fraction
    }

    private func finishUpload(_ id: UUID, file: UploadedFile?, errorText: String?) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        attachments[index].uploaded = file
        attachments[index].errorText = errorText
        attachments[index].progress = 1
    }
}

/// Persist only the composer-sized preview alongside the draft.
private func attachmentThumbnail(at url: URL) -> Data? {
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 160,
          ] as CFDictionary) else { return nil }
    let bytes = NSMutableData()
    guard let target = CGImageDestinationCreateWithData(bytes, UTType.png.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(target, image, nil)
    return CGImageDestinationFinalize(target) ? bytes as Data : nil
}
