import SwiftUI
import CollectiveKit

extension EnvironmentValues {
    @Entry var isSidebarCollapsed = false
}

/// Surface background work on the existing navigation button without resizing the chat.
struct SidebarActivityBadge: ViewModifier {
    @Environment(\.isSidebarCollapsed) private var isSidebarCollapsed
    @Environment(AppModel.self) private var app
    var chat: ChatModel?

    private var activeBots: [TargetOption] {
        guard isSidebarCollapsed else { return [] }
        return app.bots.filter { bot in
            guard bot.status == "working" || bot.status == "waiting" else { return false }
            // A bot can be busy in another conversation while this one is idle.
            guard let chat, chat.target?.kind == "bot", chat.target?.id == bot.id else { return true }
            return chat.avatarActivity != (bot.status == "waiting" ? .approval : .working)
        }
    }

    func body(content: Content) -> some View {
        let bots = activeBots
        let summary = bots.compactMap { bot in
            BotDirectoryStatus.label(for: bot.status).map { "\(bot.name): \($0)" }
        }.joined(separator: ", ")

        content
            .overlay(alignment: .topTrailing) {
                if !bots.isEmpty {
                    let approval = bots.contains { $0.status == "waiting" }
                    Image(systemName: approval ? "exclamationmark.circle.fill" : "circle.fill")
                        .font(.system(size: approval ? 14 : 8))
                        .foregroundStyle(approval ? PortalTheme.warning : PortalTheme.working)
                        .padding(2)
                        .background(PortalTheme.background, in: Circle())
                        .padding(chat == nil ? (approval ? 1 : 5) : 0)
                        .accessibilityHidden(true)
                        .allowsHitTesting(false)
                }
            }
            .accessibilityValue(summary)
    }
}
