import SwiftUI
import SwiftData

@main
struct BrainDumpApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
        .modelContainer(for: [Space.self, Item.self, OutboxEntry.self])
    }
}
