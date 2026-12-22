import SwiftUI
import CollectiveKit

/// Scroll target placed after the last message.
private let chatBottomAnchor = "chat-bottom-anchor"

@MainActor
struct ChatView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.scenePhase) private var scenePhase
    @State private var model: ChatModel
    @State private var scrollPolicy = ChatScrollPolicy()
    @State private var userIsScrolling = false
    @State private var distanceFromBottom: CGFloat = 0
    @State private var showHistory = false
    @State private var showDetails = false
    let onOpenSidebar: () -> Void

    init(app: AppModel, conversationId: String, newChatTarget: TargetOption?, onOpenSidebar: @escaping () -> Void = {}) {
        self.onOpenSidebar = onOpenSidebar
        _model = State(initialValue: ChatModel(app: app, conversationId: conversationId, newChatTarget: newChatTarget))
    }

    var body: some View {
        VStack(spacing: 0) {
            // Messages draw up to the status bar, but selection and scrolling stay below the controls.
            GeometryReader { area in
                VStack(spacing: 0) {
                    header.zIndex(1)
                    messageList
                }
                .padding(.top, area.safeAreaInsets.top)
                .clipped()
                .ignoresSafeArea(.container, edges: .top)
            }
            bottomBar
        }
        .background(PortalTheme.background)
        .sheet(isPresented: $showHistory) { history }
        .sheet(isPresented: $showDetails) { details }
        .task {
            await model.activate()
            #if DEBUG
            if model.app.isDemoSession && ProcessInfo.processInfo.arguments.contains("--demo-voice") { model.startVoice() }
            #endif
        }
        .task(id: model.conversationId) {
            while !Task.isCancelled {
                await model.refreshDelegatedApprovals()
                do { try await Task.sleep(for: .seconds(2)) } catch { break }
            }
        }
        .task(id: model.scrollToken) {
            do { try await Task.sleep(for: .milliseconds(600)) } catch { return }
            guard !Task.isCancelled, let voice = model.app.voice, voice.conversationId == model.conversationId else { return }
            let messages = model.messages.suffix(8).map { message in
                ["id": message.id, "role": message.role.rawValue, "text": message.plainText]
            }
            await voice.updateContext(messages)
        }
        .onDisappear {
            model.deactivate()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { model.deactivate() }
            else if phase == .active { Task { await model.activate() } }
        }
        .alert("Couldn't send message", item: $model.alertMessage) { _ in
            Button("OK", role: .cancel) {
                model.alertMessage = nil
            }
        } message: { message in
            Text(message)
        }
    }

    private var showsVoice: Bool {
        !model.isReadOnly && !model.isUnavailable && !model.isGroup
    }

    private var centeredBot: Bool {
        model.target?.kind == "bot" && verticalSizeClass != .compact && !dynamicTypeSize.isAccessibilitySize
    }

    private var header: some View {
        HStack(alignment: centeredBot ? .top : .center, spacing: 6) {
            Button(action: onOpenSidebar) { headerIcon("chevron.backward") }
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Open sidebar")
                .modifier(SidebarActivityBadge(chat: model))
                // Balance the two trailing buttons without expanding the back button's hit area.
                .frame(width: centeredBot && showsVoice ? 88 : 44, alignment: .leading)
            if let group = model.target, group.kind == "group" {
                GroupChatHeader(group: group)
            } else if model.target?.kind == "bot" {
                botDetailsButton
                    .frame(maxWidth: .infinity, alignment: centeredBot ? .center : .leading)
            } else {
                Text(model.target?.name ?? model.displayTitle)
                    .font(.headline).lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityLabel(model.assistantName + ", " + model.statusLabel)
            }
            HStack(spacing: 0) {
                if showsVoice {
                    Button(action: model.startVoice) { headerIcon("waveform") }
                        .accessibilityLabel("Start voice")
                        .disabled(model.isLoading || model.isStreaming || model.target == nil)
                        .accessibilityIdentifier("chat.voice")
                }
                if model.target?.kind == "bot" {
                    Menu {
                        Button("Chat history", systemImage: "clock") { showHistory = true }
                        Button("Bot details", systemImage: "info.circle") { showDetails = true }
                    } label: {
                        headerIcon("ellipsis")
                    }
                    .accessibilityLabel("Chat options")
                }
            }
            .glassEffect(.regular, in: .capsule)
        }
        .buttonStyle(.plain)
        .foregroundStyle(PortalTheme.ink)
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.header")
        .background {
            if centeredBot && !reduceTransparency {
                // Keep text behind the status bar blurred, then fade to clear at the name.
                Rectangle().fill(.thinMaterial)
                    .mask {
                        LinearGradient(colors: [.black, .black, .black.opacity(0.9), .clear],
                                       startPoint: .top, endPoint: .bottom)
                    }
                    .ignoresSafeArea(edges: .top)
                    .allowsHitTesting(false)
            } else {
                PortalTheme.background.ignoresSafeArea(edges: .top)
            }
        }
    }

    private func headerIcon(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.title3.weight(.medium))
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .frame(width: 44, height: 44)
            .contentShape(.rect)
    }

    private var botDetailsButton: some View {
        let activity = model.avatarActivity
        return Button { showDetails = true } label: {
            Group {
                if centeredBot {
                    VStack(spacing: 0) {
                        BotIdentityView(botId: model.target?.id, icon: model.assistantIcon, size: 42, activity: activity)
                            .frame(height: 46)
                        HStack(spacing: 5) {
                            if activity == .working {
                                Circle().fill(statusColor).frame(width: 7, height: 7)
                            } else if activity != .idle {
                                Image(systemName: activity == .approval ? "hand.raised.fill" : "exclamationmark.circle.fill")
                                    .foregroundStyle(statusColor)
                            }
                            Text(model.assistantName).minimumScaleFactor(0.9)
                        }
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 11).padding(.vertical, 5)
                        .glassEffect(.regular.tint(PortalTheme.surfaceSecondary.opacity(0.55)), in: .capsule)
                    }
                } else {
                    HStack(spacing: 8) {
                        BotIdentityView(botId: model.target?.id, icon: model.assistantIcon, size: 38, activity: activity)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(model.assistantName).font(.headline)
                            Text(model.statusLabel).font(.caption).foregroundStyle(statusColor)
                        }
                    }
                }
            }
            .lineLimit(1)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .accessibilityLabel("Bot details")
        .accessibilityValue(model.assistantName + ", " + model.statusLabel)
    }

    private var statusColor: Color {
        switch model.avatarActivity {
        case .working: return PortalTheme.working
        case .approval: return PortalTheme.warning
        case .attention, .unavailable: return PortalTheme.danger
        case .idle: return PortalTheme.muted
        }
    }

    private var history: some View {
        NavigationStack {
            List {
                let chats = model.app.chatConversations.filter { $0.botId == model.target?.id }
                if chats.isEmpty { Text("No side chats yet").foregroundStyle(PortalTheme.muted) }
                ForEach(chats) { chat in
                    Button {
                        showHistory = false
                        model.app.openConversation(chat.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(chat.title.isEmpty ? "Untitled chat" : chat.title)
                            if let date = chat.updatedAt { Text(date, style: .date).font(.caption).foregroundStyle(PortalTheme.muted) }
                        }.padding(.vertical, 4)
                    }
                }
            }
            .scrollContentBackground(.hidden).background(PortalTheme.background)
            .navigationTitle("Chat history").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showHistory = false } } }
        }
    }

    private var details: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    BotIdentityView(botId: model.target?.id, icon: model.assistantIcon, size: 84)
                    Text(model.assistantName).font(.title2.weight(.semibold))
                    Text(model.statusLabel).foregroundStyle(statusColor)
                    if let detail = model.target?.detail { Text(detail).foregroundStyle(PortalTheme.muted) }
                }
                .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(24)
            }
            .background(PortalTheme.background)
            .navigationTitle("Bot details").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showDetails = false } } }
        }
    }

    private var messageList: some View {
        GeometryReader { viewport in
            ScrollViewReader { proxy in
                ScrollView {
                    transcript(width: max(0, min(800, viewport.size.width - 32)))
                        .frame(width: viewport.size.width)
                }
                .accessibilityIdentifier("chat.transcript")
                .scrollClipDisabled(centeredBot && !reduceTransparency)
                .scrollEdgeEffectStyle(.soft, for: .top)
                .scrollDismissesKeyboard(.interactively)
                .onScrollGeometryChange(for: CGFloat.self) { geometry in
                    max(0, geometry.contentSize.height - geometry.visibleRect.maxY)
                } action: { _, distance in
                    distanceFromBottom = distance
                    scrollPolicy.observe(distanceFromBottom: Double(distance), userIsScrolling: userIsScrolling)
                }
                .onScrollPhaseChange { _, phase in
                    switch phase {
                    case .tracking, .interacting, .decelerating: userIsScrolling = true
                    default: userIsScrolling = false
                    }
                    scrollPolicy.observe(distanceFromBottom: Double(distanceFromBottom), userIsScrolling: userIsScrolling)
                }
                .overlay(alignment: .bottomTrailing) {
                    if !scrollPolicy.followsLatest && !model.messages.isEmpty {
                        Button {
                            userIsScrolling = false
                            scrollPolicy.jumpToLatest()
                            proxy.scrollTo(chatBottomAnchor, anchor: .bottom)
                        } label: {
                            Image(systemName: "chevron.down").font(.system(size: 18, weight: .semibold))
                                .frame(width: 44, height: 44)
                        }
                        .buttonStyle(.plain).modifier(ChatGlass(cornerRadius: 22))
                        .accessibilityLabel("Scroll to latest message")
                        .accessibilityIdentifier("chat.latest")
                        .padding(.trailing, 16).padding(.bottom, 6)
                    }
                }
                .onChange(of: model.scrollToken) { _, _ in
                    if !userIsScrolling && scrollPolicy.shouldScroll(for: model.scrollReason) {
                        proxy.scrollTo(chatBottomAnchor, anchor: .bottom)
                    }
                }
                .onChange(of: model.inlineError) { _, error in
                    // Recovery actions can arrive after the last streamed content.
                    if error != nil && scrollPolicy.shouldScroll(for: .content) {
                        proxy.scrollTo(chatBottomAnchor, anchor: .bottom)
                    }
                }
                .onChange(of: viewport.size) { _, _ in
                    if !userIsScrolling && scrollPolicy.shouldScroll(for: .layout) {
                        proxy.scrollTo(chatBottomAnchor, anchor: .bottom)
                    }
                }
                .onAppear { proxy.scrollTo(chatBottomAnchor, anchor: .bottom) }
            }
        }
    }

    private func transcript(width: CGFloat) -> some View {
            let latestMessageId = model.messages.last?.id
            return VStack(alignment: .leading, spacing: model.usesBubbles ? 12 : 24) {
                if model.isLoading {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .padding(.top, 48)
                } else if let loadError = model.loadError {
                    ContentUnavailableView {
                        Label("Couldn't load this chat", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(loadError)
                    } actions: {
                        Button("Retry loading chat") { Task { await model.load(showSpinner: true) } }
                            .buttonStyle(.bordered).frame(minHeight: 44)
                    }
                } else if model.messages.isEmpty && !model.isStreaming {
                    EmptyChatView(model: model)
                }

                // Measure every row: changing lazy estimates above the growing reply
                // can move the reader even while automatic following is paused.
                ForEach(model.delegatedApprovals) { request in
                    VStack(alignment: .leading, spacing: 10) {
                        Text("\(request.botName) needs your approval").font(.headline)
                        Text("Assigned by \(request.assignerName) · Only you can approve this action.").font(.caption).foregroundStyle(.secondary)
                        if let tool = request.tool {
                            Text(TextUtilities.toolDisplayName(tool.toolName)).font(.subheadline)
                            ScrollView { Text(tool.input?.prettyPrinted() ?? "").font(.system(.caption, design: .monospaced)).textSelection(.enabled) }.frame(maxHeight: 240)
                        }
                        ViewThatFits {
                            HStack { delegateButtons(request) }
                            VStack { delegateButtons(request) }
                        }
                        .disabled(model.answeringDelegate || request.expiresAt <= Date())
                        Text("Expires \(request.expiresAt.formatted(date: .omitted, time: .shortened))").font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(12).background(PortalTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                }
                if let error = model.delegateApprovalError { Text(error).font(.caption).foregroundStyle(PortalTheme.danger) }
                ForEach(model.messages) { message in
                    MessageView(message: message, model: model,
                        marksLatestParagraph: message.role == .assistant && message.id == latestMessageId)
                        .id(message.id)
                }

                if model.showsTypingIndicator {
                    TypingIndicator()
                }

                if let result = model.commandResult {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .top) {
                            Text(result.title).font(.subheadline.weight(.semibold))
                            Spacer(minLength: 8)
                            Button("Dismiss command result", systemImage: "xmark", action: model.dismissCommandResult)
                                .labelStyle(.iconOnly)
                                .buttonStyle(.plain)
                        }
                        ForEach(result.lines.enumerated(), id: \.offset) { line in Text(line.element).font(.subheadline) }
                    }
                    .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14).background(PortalTheme.botBubble, in: RoundedRectangle(cornerRadius: 18))
                }
                if let error = model.commandError { InlineErrorView(text: error) }
                if model.isExecutingCommand { ProgressView("Running command…").font(.footnote) }
                if let inlineError = model.inlineError {
                    InlineErrorView(text: inlineError)
                }
                if (model.needsMessageStatusCheck || model.hasUnansweredGroupPrompt) && !model.isStreaming {
                    if model.isCheckingMessageStatus {
                        ProgressView("Checking message status…").font(.footnote)
                    } else {
                        Button("Check message status") { Task { await model.checkMessageStatus() } }
                            .buttonStyle(.bordered).frame(minHeight: 44)
                    }
                    if model.canRetryOriginalMessage {
                        if model.hasUnansweredGroupPrompt {
                            Text("Retrying the group reply could repeat an action a bot already took.")
                                .font(.footnote).foregroundStyle(PortalTheme.muted)
                        }
                        Button(model.retryOriginalMessageTitle) { model.retryOriginalMessage() }
                            .buttonStyle(.bordered).frame(minHeight: 44)
                            .accessibilityHint("Retries the saved request without creating a duplicate message.")
                    }
                }
                if model.isWaitingForTasks {
                    ProgressView("Waiting for delegated tasks…").font(.footnote)
                        .accessibilityIdentifier("chat.waitingForTasks")
                } else if model.hasDetachedReply && !model.needsMessageStatusCheck {
                    Text("The reply is still running on the server.").font(.footnote)
                    Button("Reconnect to reply") { model.resume() }
                        .buttonStyle(.bordered).frame(minHeight: 44)
                }

                Color.clear
                    .frame(height: 1)
                    .id(chatBottomAnchor)
            }
            .frame(width: width)
            .padding(.horizontal, 16)
            .padding(.bottom, 12)
            .padding(.top, 12)
    }

    @ViewBuilder
    private func delegateButtons(_ request: DelegatedApproval) -> some View {
        Button(request.tool?.toolName == "workspace_bash" ? "Run" : "Allow once") { Task { await model.answerDelegate(request, approved: true) } }.buttonStyle(.borderedProminent)
        Button("Deny", role: .destructive) { Task { await model.answerDelegate(request, approved: false) } }.buttonStyle(.bordered)
        Button("Stop task", role: .destructive) { Task { await model.stopDelegate(request) } }.buttonStyle(.bordered)
    }

    @ViewBuilder
    private var bottomBar: some View {
        if model.target?.hermesTeam == true {
            VStack(spacing: 8) {
                NoticeBar(text: model.unavailableReason ?? "Open this Team Bot in the web app.", systemImage: "globe")
                if let baseURL = model.app.serverURL, let botId = model.target?.id {
                    Link("Open Team Bot on the web", destination: baseURL.appendingPathComponent("bots").appendingPathComponent(botId))
                        .font(.callout).padding(.bottom, 12)
                }
            }
        } else if model.isReadOnly {
            NoticeBar(text: "Delegated task — read only", systemImage: "lock")
        } else if model.isUnavailable {
            NoticeBar(text: model.unavailableReason ?? "This chat can't continue.", systemImage: "exclamationmark.circle")
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if let message = model.draftPersistenceMessage {
                    VStack(alignment: .leading, spacing: 8) {
                        Label(message, systemImage: "exclamationmark.triangle").font(.callout)
                            .foregroundStyle(PortalTheme.danger).textSelection(.enabled)
                            .accessibilityIdentifier("draft.persistenceError")
                        Button(model.draftPersistenceRetryTitle, action: model.retryDraftPersistence)
                            .buttonStyle(.bordered).frame(minHeight: 44)
                            .accessibilityIdentifier("draft.retryPersistence")
                    }
                    .padding(.horizontal, 16).padding(.top, 8)
                }
                ComposerView(model: model)
            }
        }
    }
}

@MainActor
struct EmptyChatView: View {
    let model: ChatModel

    var body: some View {
        VStack(spacing: 14) {
            if !model.usesBubbles {
                AvatarView(icon: model.assistantIcon, size: 48)
                Text(model.target?.name ?? "New chat")
                    .font(.title2.weight(.semibold)).multilineTextAlignment(.center)
            }
            if let detail = model.target?.detail, !detail.isEmpty {
                Text(detail)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            if let starters = model.target?.starters, !starters.isEmpty, !model.isReadOnly, !model.isUnavailable {
                VStack(spacing: 8) {
                    ForEach(starters, id: \.self) { starter in
                        Button {
                            model.sendStarter(starter)
                        } label: {
                            Text(starter)
                                .font(.callout)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .background(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .fill(PortalTheme.surfaceSecondary)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 8)
            } else if model.target?.kind == "app", !model.isReadOnly, !model.isUnavailable {
                // Openers for a plain chat only fill the composer, so the person finishes the sentence before sending.
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 8)], spacing: 8) {
                    ForEach(HomeSuggestion.all) { suggestion in
                        Button {
                            model.composerText = HomeSuggestion.draft(byAdding: suggestion, to: model.composerText)
                        } label: {
                            Text(suggestion.label)
                                .font(.callout)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .padding(.horizontal, 8)
                                .background(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .fill(PortalTheme.surfaceSecondary)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 8)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, model.usesBubbles ? 12 : 40)
        .padding(.horizontal, 8)
    }
}

@MainActor
struct NoticeBar: View {
    let text: String
    let systemImage: String

    var body: some View {
        Label(text, systemImage: systemImage)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .padding(.horizontal, 16)
            .background(.bar)
    }
}

@MainActor
struct InlineErrorView: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.octagon")
            .font(.footnote)
            .foregroundStyle(Color.red)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.red.opacity(0.08))
            )
    }
}

@MainActor
struct TypingIndicator: View {
    @State private var phase: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(Color.secondary)
                    .frame(width: 7, height: 7)
                    .opacity(phase ? 1.0 : 0.3)
                    .animation(
                        .easeInOut(duration: 0.6).repeatForever().delay(Double(index) * 0.2),
                        value: phase
                    )
            }
        }
        .padding(.vertical, 6)
        .onAppear {
            phase = !reduceMotion
        }
        .accessibilityLabel("Working")
    }
}
