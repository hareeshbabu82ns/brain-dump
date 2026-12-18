from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel

Kind = Literal["voice", "text", "link", "image", "file"]
Status = Literal["inbox", "todo", "in_progress", "waiting", "done", "archived"]


class SpaceIn(BaseModel):
    name: str
    kind: Literal["normal", "secured"] = "normal"
    color: str | None = None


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
    rrule: str | None = None
    repeat_from: Literal["schedule", "completion"] | None = None


class ItemPatch(BaseModel):
    """Fields a user can edit after the fact. Leave a field out to keep it."""
    title: str | None = None
    body: str | None = None
    transcript: str | None = None
