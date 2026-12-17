import Foundation
import SwiftData

@Model final class Space {
    @Attribute(.unique) var id: UUID
    var name: String
    var isSecured: Bool
    var color: String?

    init(id: UUID = UUID(), name: String, isSecured: Bool = false, color: String? = nil) {
        self.id = id; self.name = name; self.isSecured = isSecured; self.color = color
    }
}

enum ItemKind: String, Codable { case voice, text, link, image, file }
enum ItemStatus: String, Codable { case inbox, todo, inProgress = "in_progress", waiting, done, archived }

@Model final class Item {
    @Attribute(.unique) var clientID: UUID
    var serverID: UUID?
    var spaceID: UUID
    var kind: ItemKind
    var title: String?
    var body: String?
    var sourceURL: URL?
    var localFile: URL?
    var transcript: String?
    var status: ItemStatus
    var flag: String?
    var remindAt: Date?
    var remindHasTime: Bool
    var dueAt: Date?
    var rrule: String?          // e.g. FREQ=WEEKLY;INTERVAL=2;BYDAY=MO
    var processingState: String // pending, uploading, processing, ready, failed
    var createdAt: Date
    var updatedAt: Date

    init(spaceID: UUID, kind: ItemKind, body: String? = nil, sourceURL: URL? = nil, localFile: URL? = nil) {
        clientID = UUID(); self.spaceID = spaceID; self.kind = kind
        self.body = body; self.sourceURL = sourceURL; self.localFile = localFile
        status = .inbox; remindHasTime = false; processingState = "pending"
        createdAt = .now; updatedAt = .now
    }
}

/// Changes waiting to reach the server. Kept until the server confirms them.
@Model final class OutboxEntry {
    var clientID: UUID
    var queuedAt: Date
    var attempts: Int
    init(clientID: UUID) { self.clientID = clientID; queuedAt = .now; attempts = 0 }
}
