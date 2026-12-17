import AppIntents

/// "Dump this" for Shortcuts and the share sheet via a Shortcut.
/// Free Apple accounts can't use share extensions or App Groups, so this App Intent
/// is how other apps hand text and links to Brain dump.
struct DumpThisIntent: AppIntent {
    static let title: LocalizedStringResource = "Dump this"
    static let openAppWhenRun = false

    @Parameter(title: "Text or link") var content: String
    @Parameter(title: "Space name", default: "Inbox") var space: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        // Milestone 3: write into the SwiftData store and outbox.
        .result(dialog: "Dumped to \(space)")
    }
}

struct BrainDumpShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: DumpThisIntent(), phrases: ["Dump this in \(.applicationName)"],
                    shortTitle: "Dump this", systemImageName: "tray.and.arrow.down")
    }
}
