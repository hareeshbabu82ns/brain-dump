import mimetypes
import re
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import PurePosixPath
from uuid import UUID

from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile, WebSocket

from . import crypto, live, storage, worker
from .config import settings
from .db import migrate, pool
from .schemas import ItemIn, ItemPatch, SpaceIn


@asynccontextmanager
async def lifespan(_: FastAPI):
    pool.open()
    migrate()
    yield
    pool.close()


app = FastAPI(title="Brain dump", lifespan=lifespan, root_path=settings.root_path)


@app.get("/health")
def health() -> dict:
    return {"ok": True}


@app.get("/spaces")
def list_spaces() -> list[dict]:
    with pool.connection() as conn:
        return conn.execute(
            "SELECT id, name, kind, color, updated_at FROM spaces WHERE deleted_at IS NULL ORDER BY name"
        ).fetchall()


@app.post("/spaces", status_code=201)
def create_space(space: SpaceIn) -> dict:
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO spaces (name, kind, color) VALUES (%s, %s, %s) RETURNING id, name, kind, color",
            (space.name, space.kind, space.color),
        ).fetchone()
        if space.kind == "secured":
            wrapped = crypto.new_wrapped_space_key(str(row["id"]))
            conn.execute("UPDATE spaces SET wrapped_key = %s WHERE id = %s", (wrapped, row["id"]))
        return row


@app.post("/items", status_code=201)
def upsert_item(item: ItemIn) -> dict:
    """Insert from a device outbox. A repeated send with the same device_id and client_id
    returns the existing row instead of making a duplicate."""
    with pool.connection() as conn:
        space = conn.execute(
            "SELECT id, kind, wrapped_key FROM spaces WHERE id = %s AND deleted_at IS NULL", (item.space_id,)
        ).fetchone()
        if not space:
            raise HTTPException(404, "space not found")
        row = conn.execute(
            """
            INSERT INTO items (space_id, kind, client_id, device_id, title, source_url, status, flag,
                               priority, remind_at, remind_has_time, due_at, rrule, repeat_from)
            VALUES (%(space_id)s, %(kind)s, %(client_id)s, %(device_id)s, %(title)s, %(source_url)s,
                    %(status)s, %(flag)s, %(priority)s, %(remind_at)s, %(remind_has_time)s, %(due_at)s,
                    %(rrule)s, %(repeat_from)s)
            ON CONFLICT (device_id, client_id) DO UPDATE SET updated_at = items.updated_at
            RETURNING id, (xmax = 0) AS created
            """,
            item.model_dump(exclude={"body"}),
        ).fetchone()
        if item.body is not None and row["created"]:
            body = item.body
            if space["kind"] == "secured":
                key = crypto.unwrap_space_key(str(space["id"]), space["wrapped_key"])
                body = crypto.encrypt_text(key, body, str(row["id"]))
            conn.execute("UPDATE items SET body = %s WHERE id = %s", (body, row["id"]))
        # Processing (speech to text, OCR, link archive, tags) is queued in milestone 4.
        return {"id": row["id"], "created": row["created"]}


@app.get("/sync")
def pull_changes(since: datetime) -> dict:
    """Delta pull: everything changed after `since`, deletions included.
    Secured-space text comes back as ciphertext until the app unlocks it (milestone 5)."""
    with pool.connection() as conn:
        spaces = conn.execute("SELECT id, name, kind, color, deleted_at FROM spaces WHERE updated_at > %s", (since,)).fetchall()
        items = conn.execute(
            "SELECT * FROM items WHERE updated_at > %s ORDER BY updated_at LIMIT 500", (since,)
        ).fetchall()
    for it in items:
        it.pop("embedding", None)
    return {"spaces": spaces, "items": items}


@app.patch("/items/{item_id}")
def update_item(item_id: UUID, patch: ItemPatch) -> dict:
    """Edit an item's text: a voice item's transcript (to fix speech to text mistakes), a
    note's body, or the title. In a secured space the text is stored encrypted.

    Setting the transcript marks the item ready; if its transcription had not finished, the
    worker sees that and keeps the user's text (see worker.transcribe)."""
    fields = patch.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "nothing to change")
    with pool.connection() as conn, conn.transaction():
        item = conn.execute(
            """SELECT i.id, i.kind, i.deleted_at, s.id AS space_id, s.kind AS space_kind, s.wrapped_key
                 FROM items i JOIN spaces s ON s.id = i.space_id WHERE i.id = %s FOR UPDATE OF i""",
            (item_id,)).fetchone()
        if not item or item["deleted_at"] is not None:
            raise HTTPException(404, "item not found")
        if "transcript" in fields and item["kind"] != "voice":
            raise HTTPException(400, "only voice items have a transcript")
        sets, params = [], []
        key = None
        if item["space_kind"] == "secured" and (fields.get("transcript") is not None or fields.get("body") is not None):
            key = crypto.unwrap_space_key(str(item["space_id"]), bytes(item["wrapped_key"]))
        for name in ("title", "body", "transcript"):
            if name not in fields:
                continue
            value = fields[name]
            if value is not None and key is not None and name != "title":
                value = crypto.encrypt_text(key, value, str(item_id))
            sets.append(f"{name} = %s")
            params.append(value)
        if "transcript" in fields:
            sets.append("processing_state = 'ready'")
        row = conn.execute(
            f"UPDATE items SET {', '.join(sets)}, updated_at = now() WHERE id = %s "
            "RETURNING id, processing_state, updated_at",
            (*params, item_id)).fetchone()
    return row


@app.websocket("/live")
async def live_transcription(ws: WebSocket, language: str | None = None, sample_rate: int = 16000) -> None:
    """Live speech to text, relayed to indic-speak (see app/live.py). The web app reaches it
    at /api/live; web/start.mjs forwards the WebSocket upgrade."""
    try:
        url = live.upstream_url(settings.asr_worker_url, language, sample_rate)
    except ValueError as e:
        await ws.accept()
        await ws.send_json({"type": "error", "code": "bad_request", "message": str(e)})
        await ws.close(code=1008)
        return
    await live.relay(ws, url)


@app.delete("/items/{item_id}", status_code=204)
def delete_item(item_id: UUID) -> None:
    with pool.connection() as conn:
        conn.execute("UPDATE items SET deleted_at = now(), updated_at = now() WHERE id = %s", (item_id,))


# Upload states after which a resend of the same recording changes nothing.
_SETTLED = ("processing", "ready", "failed")


@app.post("/items/audio", status_code=201)
def upload_audio(
    response: Response,
    space_id: UUID = Form(...),
    device_id: str = Form(...),
    client_id: str = Form(...),
    file: UploadFile = File(...),
    title: str | None = Form(None),
    language: str | None = Form(None),   # optional hint for speech to text, e.g. "te"; detected if left out
    transcript: str | None = Form(None),  # the client's own (live, edited) transcript; skips speech to text
) -> dict:
    """Make a voice item from a recording and queue its transcription.

    With `transcript` (live mode: the user watched and corrected the text before saving) the
    item is stored ready with that text and no transcription is queued.

    Safe to resend from a device outbox: device_id + client_id name one item. A resend after
    the upload went through returns the same item (200) without storing or queueing again.
    The recording goes to object storage at audio/<item id>.<ext>; in a secured space it is
    encrypted with the space's key first."""
    if language is not None and not _LANGUAGE.match(language):
        raise HTTPException(400, "language must be a language code such as en or te")
    data = file.file.read(settings.max_upload_mb * 1024 * 1024 + 1)
    if not data:
        raise HTTPException(400, "the file is empty")
    if len(data) > settings.max_upload_mb * 1024 * 1024:
        raise HTTPException(413, f"the file is larger than {settings.max_upload_mb} MB")

    with pool.connection() as conn:
        space = conn.execute(
            "SELECT id, kind, wrapped_key FROM spaces WHERE id = %s AND deleted_at IS NULL", (space_id,)
        ).fetchone()
        if not space:
            raise HTTPException(404, "space not found")
        item = conn.execute(
            """
            INSERT INTO items (space_id, kind, client_id, device_id, title, language, processing_state)
            VALUES (%s, 'voice', %s, %s, %s, %s, 'uploading')
            ON CONFLICT (device_id, client_id) DO UPDATE SET updated_at = items.updated_at
            RETURNING id, space_id, kind, file_key, processing_state, deleted_at, (xmax = 0) AS created
            """,
            (space_id, client_id, device_id, title, language),
        ).fetchone()
    item_id = str(item["id"])
    if item["kind"] != "voice" or item["space_id"] != space["id"]:
        raise HTTPException(409, "this device_id and client_id already name a different item")
    if item["deleted_at"] is not None or (item["file_key"] and item["processing_state"] in _SETTLED):
        response.status_code = 200
        return {"id": item["id"], "created": False, "processing_state": item["processing_state"]}

    if space["kind"] == "secured":
        key = crypto.unwrap_space_key(str(space["id"]), space["wrapped_key"])
        data = crypto.encrypt_bytes(key, data, item_id, "audio")
    file_key = f"audio/{item_id}{_audio_suffix(file.filename, file.content_type)}"
    storage.put_bytes(file_key, data, file.content_type or "application/octet-stream")

    if transcript is not None and transcript.strip():
        text = transcript.strip()
        if space["kind"] == "secured":
            text = crypto.encrypt_text(key, text, item_id)
        if not _store_transcript(item_id, file_key, text):
            response.status_code = 200
        return {"id": item["id"], "created": bool(item["created"]), "processing_state": "ready"}
    if not _queue_transcribe(item_id, file_key):
        response.status_code = 200   # a concurrent resend got there first
    return {"id": item["id"], "created": bool(item["created"]), "processing_state": "processing"}


def _store_transcript(item_id: str, file_key: str, text: str) -> bool:
    """Point the item at its audio and store the client's transcript, ready. Returns whether
    this call stored it (False when a concurrent resend got there first)."""
    with pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT processing_state FROM items WHERE id = %s FOR UPDATE", (item_id,)).fetchone()
        if row["processing_state"] in _SETTLED:
            return False
        conn.execute(
            """UPDATE items SET file_key = %s, transcript = %s, processing_state = 'ready', updated_at = now()
                WHERE id = %s""",
            (file_key, text, item_id))
        return True


def _queue_transcribe(item_id: str, file_key: str) -> bool:
    """Point the item at its audio, set it to processing and queue transcribe in one transaction,
    so the worker never sees the job before the audio and a crash never leaves one without the
    other. Concurrent resends of the same item wait on its row lock, and the second finds it
    already processing. Returns whether this call queued the job."""
    with pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT processing_state FROM items WHERE id = %s FOR UPDATE", (item_id,)).fetchone()
        if row["processing_state"] in _SETTLED:
            return False
        conn.execute(
            "UPDATE items SET file_key = %s, processing_state = 'processing', updated_at = now() WHERE id = %s",
            (file_key, item_id),
        )
        worker.transcribe.configure(connection=conn).defer(item_id=item_id)
        return True

_LANGUAGE = re.compile(r"^[a-z]{2,3}$")
_SUFFIX = re.compile(r"^\.[a-z0-9]{1,8}$")


def _audio_suffix(filename: str | None, content_type: str | None) -> str:
    """Keep the file's extension (indic-speak uses it to decode); else guess it from the type."""
    suffix = PurePosixPath(filename or "").suffix.lower()
    if _SUFFIX.match(suffix):
        return suffix
    base = (content_type or "").split(";")[0].strip().lower()
    guessed = {"audio/webm": ".webm", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a",
               "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/aac": ".aac"}.get(base)
    return guessed or mimetypes.guess_extension(base) or ""
