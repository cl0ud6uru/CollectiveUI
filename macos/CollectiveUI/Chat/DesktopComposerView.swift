import SwiftUI
import CollectiveKit

@MainActor
struct DesktopComposerView: View {
    @Environment(DesktopWorkspace.self) private var workspace
    @Bindable var model: ChatModel
    @FocusState private var isFocused: Bool
    @State private var showingCommands = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if model.isReadOnly || model.isUnavailable {
                Text(model.unavailableReason ?? "This delegated conversation is read only.")
                    .foregroundStyle(PortalTheme.muted)
            } else {
                ForEach(model.attachments) { attachment in
                    HStack {
                        Label(attachment.filename, systemImage: "paperclip")
                        if let error = attachment.errorText { Text(error).foregroundStyle(PortalTheme.danger) }
                        Spacer()
                        Button("Remove Attachment", systemImage: "xmark") { model.removeAttachment(id: attachment.id) }
                            .labelStyle(.iconOnly)
                    }
                }
                VStack(alignment: .leading, spacing: 10) {
                    // Measuring text grows the native editor to seven lines; longer drafts scroll.
                    Text(model.composerText.isEmpty ? " " : model.composerText + "\n")
                        .font(.body).lineLimit(1...7).padding(5)
                        .frame(maxWidth: .infinity, minHeight: 42, alignment: .topLeading)
                        .hidden().accessibilityHidden(true)
                        .overlay(alignment: .topLeading) {
                            ZStack(alignment: .topLeading) {
                                TextEditor(text: $model.composerText)
                                    .font(.body).scrollContentBackground(.hidden)
                                    .focused($isFocused)
                                    .background {
                                        DesktopComposerKeyHandler {
                                            guard workspace.chat === model else { return false }
                                            if model.canSend { model.send() }
                                            return true
                                        }
                                        .frame(width: 0, height: 0)
                                        .allowsHitTesting(false).accessibilityHidden(true)
                                    }
                                    .accessibilityLabel(placeholder)
                                    .accessibilityHint("Enter sends your message. Shift Enter inserts a new line.")
                                    .accessibilityIdentifier("chat.composer")
                                if model.composerText.isEmpty {
                                    Text(placeholder).foregroundStyle(PortalTheme.muted).padding(5)
                                        .allowsHitTesting(false).accessibilityHidden(true)
                                }
                            }
                        }
                    HStack {
                        commandButton
                        if model.isExecutingCommand {
                            ProgressView("Running command…")
                                .controlSize(.small)
                                .accessibilityIdentifier("chat.commandProgress")
                        } else {
                            ViewThatFits(in: .horizontal) {
                                Text("Enter to send · ⇧Enter for a new line")
                                Text("Enter to send")
                            }
                            .font(.caption).foregroundStyle(PortalTheme.muted)
                        }
                        Spacer(minLength: 8)
                        if model.isStreaming {
                            Button(model.isStopping ? "Stopping reply" : "Stop reply", systemImage: "stop.fill", action: model.stop)
                                .labelStyle(.iconOnly).buttonStyle(.plain)
                                .frame(width: 36, height: 36)
                                .background(PortalTheme.ink, in: Circle())
                                .foregroundStyle(PortalTheme.onInk)
                                .disabled(model.isStopping)
                                .help("Stop reply (⌘.)").accessibilityIdentifier("chat.stop")
                        } else {
                            Button("Send message", systemImage: "arrow.up") {
                                model.send()
                                isFocused = true
                            }
                            .labelStyle(.iconOnly).buttonStyle(.plain)
                            .font(.title3.weight(.semibold)).frame(width: 36, height: 36)
                            .background(model.canSend ? PortalTheme.ink : PortalTheme.surfaceSecondary, in: Circle())
                            .foregroundStyle(model.canSend ? PortalTheme.onInk : PortalTheme.muted)
                            .disabled(!model.canSend).help("Send message (Enter)")
                            .accessibilityIdentifier("chat.send")
                        }
                    }
                }
                .padding(14)
                .background(PortalTheme.surface, in: .rect(cornerRadius: DesktopLayout.composerRadius))
                .overlay {
                    RoundedRectangle(cornerRadius: DesktopLayout.composerRadius)
                        .strokeBorder(isFocused ? PortalTheme.muted : PortalTheme.border, lineWidth: 1)
                        .allowsHitTesting(false)
                }
            }
        }
        .frame(maxWidth: DesktopLayout.transcriptWidth)
        .padding(.horizontal, DesktopLayout.pageInset).padding(.top, 10).padding(.bottom, 18)
        .frame(maxWidth: .infinity)
    }

    private var commandButton: some View {
        Button("Commands", systemImage: "command") { showingCommands = true }
            .fixedSize()
            .keyboardShortcut("/")
            .disabled(model.target == nil || model.isExecutingCommand)
            .help("Insert a command or skill into your draft (⌘/)")
            .accessibilityIdentifier("chat.commands")
            .popover(isPresented: $showingCommands, arrowEdge: .top) {
                DesktopCommandPicker(model: model, insert: insertCommand)
            }
    }

    private func insertCommand(_ command: ComposerCommand) {
        guard workspace.chat === model, !model.isExecutingCommand, model.commands.contains(command) else { return }
        model.composerText = ComposerCommands.inserting(command.value, into: model.composerText)
        showingCommands = false
        isFocused = true
    }

    private var placeholder: String {
        model.target?.kind == "bot" ? "Message \(model.assistantName)" : "Ask anything"
    }
}

@MainActor
private struct DesktopCommandPicker: View {
    let model: ChatModel
    let insert: (ComposerCommand) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @FocusState private var filterFocused: Bool

    var body: some View {
        let commands = model.commands
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = commands.filter {
            term.isEmpty || $0.value.localizedStandardContains(term) ||
                (!term.hasPrefix("/") && $0.description.localizedStandardContains(term))
        }
        VStack(alignment: .leading, spacing: 10) {
            if commands.isEmpty {
                Text("No commands are available in this chat.")
            } else {
                TextField("Filter commands and skills", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .focused($filterFocused)
                    .onAppear { filterFocused = true }
                    .onSubmit { if let command = matches.first { insert(command) } }
                if matches.isEmpty {
                    Text("No matching commands or skills.").foregroundStyle(.secondary)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            section(model.target?.hermes == true ? "Hermes controls" : "Commands",
                                    options: matches.filter { !$0.isSkill })
                            section("Skills for this bot", options: matches.filter(\.isSkill))
                        }
                    }
                    .frame(maxHeight: 260)
                    .fixedSize(horizontal: false, vertical: true)
                }
                Divider()
                Text("Return adds the first match to your draft.").font(.caption).foregroundStyle(.secondary)
            }
            if let warning = model.commandCatalog?.capabilityWarning {
                Text(warning).font(.callout).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(width: 340)
        .onExitCommand { dismiss() }
    }

    @ViewBuilder
    private func section(_ title: LocalizedStringKey, options: [ComposerCommand]) -> some View {
        if !options.isEmpty {
            Text(title).font(.subheadline.bold()).foregroundStyle(.secondary).padding(.top, 4)
            ForEach(options) { command in
                Button { insert(command) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(command.value).monospaced()
                        Text(command.description).font(.callout).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("command.insert." + command.value)
            }
        }
    }
}
