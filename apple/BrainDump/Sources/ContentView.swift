import SwiftUI
import SwiftData

struct ContentView: View {
    @Environment(\.modelContext) private var context
    @Query(sort: \Space.name) private var spaces: [Space]
    @State private var selected: Space?
    @State private var text = ""

    var body: some View {
        NavigationSplitView {
            List(spaces, selection: $selected) { space in
                Label(space.name, systemImage: space.isSecured ? "lock.fill" : "tray")
                    .tag(space)
            }
            .navigationTitle("Spaces")
            .toolbar {
                Button("New space", systemImage: "plus") {
                    context.insert(Space(name: "New space"))
                }
            }
        } detail: {
            VStack(alignment: .leading) {
                TextField("Type, paste a link, anything", text: $text, axis: .vertical)
                    .lineLimit(4...10)
                    .textFieldStyle(.roundedBorder)
                Button("Dump it") { dump() }
                    .buttonStyle(.borderedProminent)
                    .disabled(selected == nil || text.isEmpty)
                Spacer()
            }
            .padding()
            .navigationTitle(selected?.name ?? "Brain dump")
        }
    }

    private func dump() {
        guard let space = selected else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let url = URL(string: trimmed).flatMap { $0.scheme?.hasPrefix("http") == true ? $0 : nil }
        let item = Item(spaceID: space.id, kind: url == nil ? .text : .link,
                        body: url == nil ? trimmed : nil, sourceURL: url)
        context.insert(item)
        context.insert(OutboxEntry(clientID: item.clientID))
        text = ""
        // SyncService sends the outbox when the server is reachable (milestone 2).
    }
}
