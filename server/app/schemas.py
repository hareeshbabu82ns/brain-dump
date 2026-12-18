from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

Kind = Literal["voice", "text", "link", "image", "file"]
Status = Literal["inbox", "todo", "in_progress", "waiting", "done", "archived"]
View = Literal["all", "inbox", "today", "upcoming", "overdue", "flagged", "done", "archived", "trash", "reminders"]


class SpaceIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: Literal["normal", "secured"] = "normal"
    color: str | None = Field(None, max_length=32)
    icon: str | None = Field(None, max_length=32)


class SpacePatch(BaseModel):
    """Leave a field out to keep it. A space's kind can't change (its items would need re-encrypting)."""
    name: str | None = Field(None, min_length=1, max_length=80)
    color: str | None = Field(None, max_length=32)
    icon: str | None = Field(None, max_length=32)
    sort_order: int | None = None


class ItemIn(BaseModel):
    """What a device sends from its outbox. client_id + device_id make retries safe."""
    space_id: UUID
    kind: Kind
    client_id: str
    device_id: str
    title: str | None = None
    body: str | None = None
    source_url: str | None = None
    status: Status = "inbox"
    flag: str | None = None
    priority: int | None = None
    remind_at: datetime | None = None
    remind_has_time: bool = False
    due_at: datetime | None = None
    due_has_time: bool = False
    rrule: str | None = None
    repeat_from: Literal["schedule", "completion"] | None = None
    tags: list[str] = []


class ItemPatch(BaseModel):
    """Fields a user can change after the fact. Leave a field out to keep it; send null to clear it.

    Setting status to "done" on a repeating item moves it to its next date instead (see
    app/repeat.py); send `tz` (the device's IANA time zone) so weekdays count in local time."""
    title: str | None = None
    body: str | None = None
    transcript: str | None = None
    source_url: str | None = None
    status: Status | None = None
    flag: str | None = Field(None, max_length=32)
    priority: int | None = Field(None, ge=1, le=3)
    remind_at: datetime | None = None
    remind_has_time: bool | None = None
    due_at: datetime | None = None
    due_has_time: bool | None = None
    rrule: str | None = None
    repeat_from: Literal["schedule", "completion"] | None = None
    tags: list[str] | None = None
    space_id: UUID | None = None
    tz: str | None = None
