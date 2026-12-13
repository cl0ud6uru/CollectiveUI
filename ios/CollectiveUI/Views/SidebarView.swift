import SwiftUI
import CollectiveKit

@MainActor
struct SidebarView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var showCompose: Bool
    @Binding var showInbox: Bool
    @Binding var showSettings: Bool
    var onClose: () -> Void = {}
    var onCollapse: () -> Void = {}
    @State private var showSearch = false
    @State private var showBots = false
    @FocusState private var searchFocused: Bool

    @State private var search = SidebarSearch()
    @State private var renameTarget: ConversationSummary? = nil
    @State private var renameText: String = ""
    @State private var deleteTarget: ConversationSummary? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                PortalMark(size: 26)
                Text(model.appName).font(.subheadline.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 0)
                PortalIconButton(label: "Close sidebar", symbol: "sidebar.left", action: onCollapse)
            }
            .padding(.leading, 18)
            .padding(.trailing, 8)
            .padding(.vertical, 4)

            if showSearch { searchField }
            List {
                if !showSearch { navigationActions }
                if search.query.isEmpty {
                    botsSection
                    projectsSection
                    chatsSections
                    if model.shell == nil { loadingRow }
                } else {
                    searchSection
                }
            }
            .listStyle(.plain)
            .environment(\.defaultMinListRowHeight, 44)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await model.refreshShell() }

            Divider().overlay(PortalTheme.border)
            Button { showSettings = true } label: {
                Group {
                    if dynamicTypeSize.isAccessibilitySize {
                        Label("Settings", systemImage: "gearshape")
                            .font(.subheadline)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        accountFooter
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 8)
                .frame(minHeight: 52)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Settings")
            .accessibilityValue(model.sessionInfo?.user?.name ?? model.shell?.user?.name ?? "")
        }
        .background(PortalTheme.sidebar)
        .sheet(isPresented: $showBots) { botDirectory }
        .task(id: search.requestID) { await search.load(using: model.api) }
        .onAppear {
            #if DEBUG
            applyDemoSearch()
            #endif
        }
        .alert("Rename chat", item: $renameTarget) { target in
            TextField("Title", text: $renameText)
            Button("Save") {
                let title = renameText
                Task {
                    await model.rename(target, to: title)
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Delete chat?", item: $deleteTarget) { target in
            Button("Delete", role: .destructive) {
                Task {
                    await model.delete(target)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("This chat will be permanently deleted.")
        }
    }

    private var searchField: some View {
        HStack(spacing: 4) {
            Button(action: closeSearch) {
                Label("Close search", systemImage: "chevron.backward")
                    .labelStyle(.iconOnly)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            TextField("Search chats and bots", text: $search.text)
                .focused($searchFocused)
                .submitLabel(.search)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .onSubmit { searchFocused = false }
                .onKeyPress(.escape) {
                    closeSearch()
                    return .handled
                }
            if !search.text.isEmpty {
                Button {
                    search.text = ""
                    searchFocused = true
                } label: {
                    Label("Clear search", systemImage: "xmark.circle.fill")
                        .labelStyle(.iconOnly)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .foregroundStyle(PortalTheme.muted)
            }
        }
        .buttonStyle(.plain)
        .background(PortalTheme.surfaceSecondary, in: .rect(cornerRadius: 10))
        .padding(.horizontal, 12)
    }

    private var navigationActions: some View {
        Section {
            navigationAction("Home", symbol: "house") { model.selection = nil; onClose() }
            navigationAction("New chat", symbol: "square.and.pencil") { showCompose = true }
            navigationAction("Search chats", symbol: "magnifyingglass") {
                showSearch = true
                searchFocused = true
            }
            .keyboardShortcut("k")
            navigationAction("Bots", symbol: "square.grid.2x2") { showBots = true }
            navigationAction("Inbox", symbol: "bell", count: model.inboxUnread) { showInbox = true }
        }
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
    }

    private var accountFooter: some View {
        HStack(spacing: 10) {
            Image(systemName: "person.crop.circle").font(.title2)
            VStack(alignment: .leading, spacing: 3) {
                Text(model.sessionInfo?.user?.name ?? model.shell?.user?.name ?? "Settings").font(.subheadline.weight(.medium)).lineLimit(1)
                Text("Account & settings").font(.caption).foregroundStyle(PortalTheme.muted)
            }
            Spacer()
            Image(systemName: "gearshape").font(.subheadline)
        }
    }

    private func navigationAction(_ title: String, symbol: String, count: Int = 0, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.system(size: 17)).frame(width: 20)
                Text(title).font(.subheadline)
                Spacer()
                if count > 0 {
                    Text(String(count)).font(.caption2.weight(.semibold))
                        .foregroundStyle(PortalTheme.onInk)
                        .padding(.horizontal, 6).padding(.vertical, 3)
                        .background(PortalTheme.ink, in: Capsule())
                }
            }.contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    // MARK: - Sections

    @ViewBuilder
    private var botsSection: some View {
        if !model.bots.isEmpty {
            Section("Bot homes") {
                ForEach(model.bots) { bot in
                    Button {
                        model.selection = .bot(botId: bot.id, kind: "home", nonce: "home")
                        onClose()
                    } label: {
                        BotRow(bot: bot).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens this bot's home conversation")
                    .listRowSeparator(.hidden)
                    .listRowBackground(activeBotId == bot.id ? PortalTheme.surfaceSecondary : Color.clear)
                    .contextMenu {
                        Button {
                            model.selection = .bot(botId: bot.id, kind: "home", nonce: "home")
                            onClose()
                        } label: {
                            Label("Open bot home", systemImage: "house")
                        }
                        Button {
                            model.selection = .bot(botId: bot.id, kind: "side", nonce: UUID().uuidString)
                            onClose()
                        } label: {
                            Label("New side chat", systemImage: "plus.bubble")
                        }
                    }
                }
            }
        }
    }

    private var activeBotId: String? {
        switch model.selection {
        case .bot(let id, _, _): return id
        case .conversation(let id): return model.shell?.conversations.first { $0.id == id }?.botId
        case .newChat(_, let target): return target.kind == "bot" ? target.id : nil
        case nil: return nil
        }
    }

    private var botDirectory: some View {
        BotDirectoryView(bots: model.bots) { bot in
            openDirectoryBot(bot, kind: "home")
        } newSideChat: { bot in
            openDirectoryBot(bot, kind: "side")
        }
    }

    private func openDirectoryBot(_ bot: TargetOption, kind: String) {
        model.selection = .bot(botId: bot.id, kind: kind, nonce: kind == "home" ? "home" : UUID().uuidString)
        showBots = false
        onClose()
    }

    @ViewBuilder
    private var projectsSection: some View {
        if let folders = model.shell?.folders, !folders.isEmpty {
            Section("Projects") {
                ForEach(folders) { folder in
                    DisclosureGroup {
                        let chats = model.chatConversations.filter { $0.folderId == folder.id }
                        if chats.isEmpty { Text("No chats yet").font(.caption).foregroundStyle(PortalTheme.muted) }
                        ForEach(chats) { conversationRow($0) }
                    } label: { Label(folder.name, systemImage: "folder").font(.subheadline) }
                    .listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
            }
        }
    }

    private var unfiledChats: [ConversationSummary] {
        let folderIds = Set((model.shell?.folders ?? []).map(\.id))
        return model.chatConversations.filter { $0.folderId.map { !folderIds.contains($0) } ?? true }
    }

    @ViewBuilder
    private var chatsSections: some View {
        ForEach(ConversationGrouping.sections(for: unfiledChats)) { section in
            Section(section.title) {
                ForEach(section.conversations) { conversation in
                    conversationRow(conversation)
                }
            }
        }
    }

    private func conversationRow(_ conversation: ConversationSummary) -> some View {
        Button {
            model.openConversation(conversation.id)
            onClose()
        } label: {
            ConversationRow(conversation: conversation).contentShape(Rectangle())
        }
        .accessibilityIdentifier("conversation." + conversation.id)
        .buttonStyle(.plain)
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Task {
                    await model.setPinned(conversation, pinned: !conversation.pinned)
                }
            } label: {
                Label(conversation.pinned ? "Unpin" : "Pin", systemImage: conversation.pinned ? "pin.slash" : "pin")
            }
            .tint(Color.orange)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                deleteTarget = conversation
            } label: {
                Label("Delete", systemImage: "trash")
            }
            .tint(Color.red)
            Button {
                Task {
                    await model.archive(conversation)
                }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
            .tint(Color.indigo)
        }
        .contextMenu {
            Button {
                renameText = conversation.title
                renameTarget = conversation
            } label: {
                Label("Rename", systemImage: "pencil")
            }
            Button {
                Task {
                    await model.setPinned(conversation, pinned: !conversation.pinned)
                }
            } label: {
                Label(conversation.pinned ? "Unpin" : "Pin", systemImage: conversation.pinned ? "pin.slash" : "pin")
            }
            Button {
                Task {
                    await model.archive(conversation)
                }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
            Button(role: .destructive) {
                deleteTarget = conversation
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
    }

    @ViewBuilder
    private var searchSection: some View {
        let bots = search.matchingBots(in: model.shell?.bots ?? [])
        if !bots.isEmpty {
            Section("Bots") {
                ForEach(bots) { bot in
                    Button {
                        closeSearch()
                        openDirectoryBot(bot, kind: "home")
                    } label: {
                        BotRow(bot: bot, showLabel: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityHint("Opens this bot's home conversation")
                    .buttonStyle(.plain)
                }
            }
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
        }
        switch search.history {
        case .idle: EmptyView()
        case .loading: ProgressView("Searching chats…")
        case .failed:
            VStack(alignment: .leading, spacing: 4) {
                Text("Couldn’t search chats")
                Button("Try again", systemImage: "arrow.clockwise", action: search.reload)
                    .frame(minHeight: 44)
            }
            .listRowBackground(Color.clear)
        case .matches(let results):
            if !results.isEmpty {
                Section("Chats") {
                    ForEach(results) { result in
                        Button {
                            closeSearch()
                            model.openConversation(result.conversationId)
                            onClose()
                        } label: {
                            SearchResultRow(result: result)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            } else if bots.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("No matching chats or bots")
                    Text("Try a different name or keyword.").font(.footnote).foregroundStyle(.secondary)
                }
                .listRowBackground(Color.clear)
            }
        }
    }

    private var loadingRow: some View {
        HStack {
            Spacer()
            if let error = model.shellError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            } else {
                ProgressView()
            }
            Spacer()
        }
        .listRowBackground(Color.clear)
    }

    // MARK: - Helpers

    #if DEBUG
    /// `--demo-screen search` shows results for a sample query.
    private func applyDemoSearch() {
        guard DemoMode.isEnabled, model.isDemoSession, DemoMode.screen == "search", !DemoRuntime.searchApplied else { return }
        DemoRuntime.searchApplied = true
        showSearch = true
        search.text = "vector"
    }
    #endif

    private func closeSearch() {
        search.text = ""
        searchFocused = false
        showSearch = false
    }
}

@MainActor
struct InboxIcon: View {
    let unread: Int

    var body: some View {
        Image(systemName: "tray")
            .overlay(alignment: .topTrailing) {
                if unread > 0 {
                    Text(unread > 99 ? "99+" : String(unread))
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Color.white)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.red))
                        .offset(x: 10, y: -8)
                }
            }
    }
}

@MainActor
struct BotRow: View {
    let bot: TargetOption
    var showLabel = false

    private var subtitle: String? {
        if showLabel, let label = bot.label, !label.isEmpty { return label }
        if bot.status == "waiting" { return "Needs your approval" }
        if bot.status == "working" { return "Working…" }
        if let preview = bot.preview, !preview.isEmpty {
            return preview
        }
        if let detail = bot.detail, !detail.isEmpty {
            return detail
        }
        return nil
    }

    var body: some View {
        HStack(spacing: 12) {
            BotIdentityView(botId: bot.id, icon: bot.icon, size: 32, activity: bot.status == "working" ? .working : bot.status == "waiting" ? .approval : .idle)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(bot.name)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                    if bot.pinned { Image(systemName: "pin").font(.caption2).foregroundStyle(PortalTheme.subtle).accessibilityLabel("Pinned") }
                    if bot.status == "working" {
                        Circle().fill(PortalTheme.working).frame(width: 7, height: 7)
                            .accessibilityLabel("Working")
                    } else if bot.status == "waiting" {
                        Circle()
                            .fill(PortalTheme.warning)
                            .frame(width: 8, height: 8)
                            .accessibilityLabel("Waiting for you")
                    }
                }
                if let subtitle {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(bot.status == "waiting" ? PortalTheme.warning : bot.status == "working" ? PortalTheme.working : PortalTheme.muted)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

@MainActor
struct ConversationRow: View {
    let conversation: ConversationSummary

    var body: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    if conversation.source == "routine" {
                        Image(systemName: "clock")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if conversation.source == "delegation" {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if conversation.isGroup {
                        Image(systemName: "person.3")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Text(conversation.title.isEmpty ? "New chat" : conversation.title)
                        .font(.subheadline)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if conversation.taskActivity?.unread == true {
                Circle()
                    .fill(Color.accentColor)
                    .frame(width: 8, height: 8)
                    .accessibilityLabel("Unread activity")
            }
        }
    }
}

@MainActor
struct SearchResultRow: View {
    let result: SearchResult

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(result.title.isEmpty ? "Untitled chat" : result.title)
                .lineLimit(2)
            if let snippet = result.snippet, !snippet.isEmpty {
                Text(TextUtilities.stripHTML(snippet))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
    }
}
