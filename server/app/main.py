import mimetypes
import re
from contextlib import asynccontextmanager
from datetime import datetime, time, timedelta, timezone
from pathlib import PurePosixPath
from urllib.parse import quote
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi.concurrency import run_in_threadpool
from fastapi import FastAPI, File, Form, Header, HTTPException, Query, Request, Response, UploadFile, WebSocket

from . import ai, auth, crypto, live, repeat, storage, worker
from .config import settings
from .db import migrate, pool
from .schemas import ItemIn, ItemPatch, SpaceIn, SpacePatch, View


@asynccontextmanager
async def lifespan(_: FastAPI):
    pool.open()
    migrate()
    with pool.connection() as conn, conn.transaction():
        ai.seed_from_env(conn)
        auth.announce_setup(conn)
    yield
    pool.close()


app = FastAPI(title="Brain dump", lifespan=lifespan, root_path=settings.root_path)
app.include_router(ai.router)
app.include_router(auth.router)


@app.middleware("http")
async def require_sign_in(request: Request, call_next):
    """Every route needs a signed-in, unlocked device except the few in auth.PUBLIC."""
    path = request.scope.get("path", "")
    root = request.scope.get("root_path", "")
    if root and path.startswith(root):
        path = path[len(root):] or "/"
    if path in auth.PUBLIC:
        return await call_next(request)
    result = await run_in_threadpool(auth.authenticate, request)
    if not isinstance(result, dict):
        return result
    request.state.session = result
    return await call_next(request)

# Every column a client sees (not the search vector or the embedding).
ITEM_FIELDS = ("id", "space_id", "kind", "title", "body", "source_url", "file_key", "file_name", "file_type",
               "file_size", "link_meta", "transcript", "language", "tags", "status", "flag", "priority", "remind_at",
               "remind_has_time", "due_at", "due_has_time", "rrule", "repeat_from", "processing_state",
               "completed_at", "asr_model", "client_id", "device_id", "created_at", "updated_at", "deleted_at")
ITEM_COLUMNS = ", ".join(f"i.{f}" for f in ITEM_FIELDS)

OPEN = "i.status NOT IN ('done', 'archived')"


@app.get("/health")
def health() -> dict:
    return {"ok": True}


# -- spaces ------------------------------------------------------------------------------------

@app.get("/spaces")
def list_spaces() -> list[dict]:
    with pool.connection() as conn:
        return conn.execute(
            """SELECT id, name, kind, color, icon, sort_order, updated_at FROM spaces
                WHERE deleted_at IS NULL ORDER BY sort_order, lower(name)"""
        ).fetchall()


@app.post("/spaces", status_code=201)
def create_space(space: SpaceIn) -> dict:
    with pool.connection() as conn:
        row = conn.execute(
            """INSERT INTO spaces (name, kind, color, icon, sort_order)
               VALUES (%s, %s, %s, %s, (SELECT coalesce(max(sort_order), 0) + 1 FROM spaces))
               RETURNING id, name, kind, color, icon, sort_order""",
            (space.name.strip(), space.kind, space.color, space.icon),
        ).fetchone()
        if space.kind == "secured":
            wrapped = crypto.new_wrapped_space_key(str(row["id"]))
            conn.execute("UPDATE spaces SET wrapped_key = %s WHERE id = %s", (wrapped, row["id"]))
        return row


@app.patch("/spaces/{space_id}")
def update_space(space_id: UUID, patch: SpacePatch) -> dict:
    fields = patch.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "nothing to change")
    if "name" in fields:
        if not fields["name"]:
            raise HTTPException(400, "a space needs a name")
        fields["name"] = fields["name"].strip()
    sets = ", ".join(f"{k} = %s" for k in fields)
    with pool.connection() as conn:
        row = conn.execute(
            f"""UPDATE spaces SET {sets}, updated_at = now() WHERE id = %s AND deleted_at IS NULL
                RETURNING id, name, kind, color, icon, sort_order""",
            (*fields.values(), space_id)).fetchone()
    if not row:
        raise HTTPException(404, "space not found")
    return row


@app.delete("/spaces/{space_id}", status_code=204)
def delete_space(space_id: UUID) -> None:
    """Delete an empty space (items in the trash count as gone). Move or delete its items first,
    and keep at least one space."""
    with pool.connection() as conn, conn.transaction():
        live_spaces = conn.execute("SELECT count(*) AS n FROM spaces WHERE deleted_at IS NULL").fetchone()["n"]
        space = conn.execute("SELECT id FROM spaces WHERE id = %s AND deleted_at IS NULL", (space_id,)).fetchone()
        if not space:
            raise HTTPException(404, "space not found")
        if live_spaces <= 1:
            raise HTTPException(409, "keep at least one space")
        left = conn.execute("SELECT count(*) AS n FROM items WHERE space_id = %s AND deleted_at IS NULL",
                            (space_id,)).fetchone()["n"]
        if left:
            raise HTTPException(409, f"the space still has {left} item{'s' if left != 1 else ''}: move or delete them first")
        conn.execute("UPDATE spaces SET deleted_at = now(), updated_at = now() WHERE id = %s", (space_id,))


# -- reading items ----------------------------------------------------------------------------------

def _zone(tz: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(tz or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        raise HTTPException(400, "tz must be an IANA time zone such as Asia/Kolkata")


def _day_bounds(tz: str | None) -> tuple[datetime, datetime]:
    """Start of today and of tomorrow in the user's time zone."""
    zone = _zone(tz)
    today = datetime.now(zone).date()
    start = datetime.combine(today, time(0), zone)
    return start, datetime.combine(today + timedelta(days=1), time(0), zone)


# A due date without a time is overdue from the next day; with a time, from that moment.
OVERDUE = "(i.due_at IS NOT NULL AND ((i.due_has_time AND i.due_at < now()) OR (NOT i.due_has_time AND i.due_at < %(start)s)))"
SOONEST = "least(i.remind_at, i.due_at)"

VIEWS: dict[str, tuple[str, str]] = {
    # view: (condition, order)
    "all": ("i.status <> 'archived'", "i.created_at DESC"),
    "inbox": ("i.status = 'inbox'", "i.created_at DESC"),
    "today": (f"{OPEN} AND (i.remind_at < %(end)s OR i.due_at < %(end)s)", f"{SOONEST} ASC NULLS LAST, i.created_at DESC"),
    "upcoming": (f"{OPEN} AND (i.remind_at >= %(end)s OR i.due_at >= %(end)s)", f"{SOONEST} ASC"),
    "overdue": (f"{OPEN} AND {OVERDUE}", "i.due_at ASC"),
    "flagged": (f"{OPEN} AND i.flag IS NOT NULL", "i.priority ASC NULLS LAST, i.created_at DESC"),
    "done": ("i.status = 'done'", "i.completed_at DESC NULLS LAST, i.updated_at DESC"),
    "archived": ("i.status = 'archived'", "i.updated_at DESC"),
    "trash": ("TRUE", "i.deleted_at DESC"),
    # Reminders due from a day ago to two days ahead: what a client schedules or shows.
    "reminders": (f"{OPEN} AND i.remind_at BETWEEN now() - interval '1 day' AND now() + interval '2 days'",
                  "i.remind_at ASC"),
}


@app.get("/items")
def list_items(
    view: View = "all",
    space_id: UUID | None = None,
    status: str | None = None,
    flag: str | None = None,
    kind: str | None = None,
    tag: str | None = None,
    q: str | None = Query(None, max_length=200),
    tz: str | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    """Items for one view, newest or soonest first, with optional filters and search.

    Views: all, inbox, today, upcoming, overdue, flagged, done, archived, trash, reminders. `tz` is
    the device's time zone, so "today" is the user's day. Search (`q`) matches words and parts of
    words in titles, text, transcripts, links and file names; secured spaces are left out of it."""
    start, end = _day_bounds(tz)
    cond, order = VIEWS[view]
    where = [cond, "s.deleted_at IS NULL", "i.deleted_at IS NOT NULL" if view == "trash" else "i.deleted_at IS NULL"]
    params: dict = {"start": start, "end": end, "limit": limit + 1, "offset": offset}
    if space_id:
        where.append("i.space_id = %(space_id)s")
        params["space_id"] = space_id
    if status:
        where.append("i.status = %(status)s")
        params["status"] = status
    if flag:
        where.append("i.flag = %(flag)s")
        params["flag"] = flag
    if kind:
        where.append("i.kind = %(kind)s")
        params["kind"] = kind
    if tag:
        where.append("%(tag)s = ANY(i.tags)")
        params["tag"] = tag
    rank = ""
    if q and q.strip():
        params["q"] = q.strip()
        params["like"] = "%" + re.sub(r"([%_\\])", r"\\\1", q.strip()) + "%"
        where.append("""s.kind <> 'secured' AND (i.search @@ websearch_to_tsquery('simple', %(q)s)
            OR i.title ILIKE %(like)s OR i.body ILIKE %(like)s OR i.transcript ILIKE %(like)s
            OR i.source_url ILIKE %(like)s OR i.file_name ILIKE %(like)s OR i.link_meta->>'description' ILIKE %(like)s
            OR EXISTS (SELECT 1 FROM unnest(i.tags) t WHERE t ILIKE %(like)s))""")
        rank = "ts_rank(i.search, websearch_to_tsquery('simple', %(q)s)) DESC, "
    with pool.connection() as conn:
        rows = conn.execute(
            f"""SELECT {ITEM_COLUMNS}, s.kind AS space_kind FROM items i JOIN spaces s ON s.id = i.space_id
                 WHERE {' AND '.join(where)} ORDER BY {rank}{order} LIMIT %(limit)s OFFSET %(offset)s""",
            params).fetchall()
    return {"items": rows[:limit], "more": len(rows) > limit}


@app.get("/overview")
def overview(tz: str | None = None) -> dict:
    """Counts for the sidebar: each view, open items per space, and tags in use."""
    start, end = _day_bounds(tz)
    p = {"start": start, "end": end}
    with pool.connection() as conn:
        counts = conn.execute(
            f"""SELECT count(*) FILTER (WHERE i.status = 'inbox') AS inbox,
                       count(*) FILTER (WHERE {OPEN} AND (i.remind_at < %(end)s OR i.due_at < %(end)s)) AS today,
                       count(*) FILTER (WHERE {OPEN} AND (i.remind_at >= %(end)s OR i.due_at >= %(end)s)) AS upcoming,
                       count(*) FILTER (WHERE {OPEN} AND {OVERDUE}) AS overdue,
                       count(*) FILTER (WHERE {OPEN} AND i.flag IS NOT NULL) AS flagged,
                       count(*) FILTER (WHERE i.status <> 'archived') AS "all"
                  FROM items i JOIN spaces s ON s.id = i.space_id
                 WHERE i.deleted_at IS NULL AND s.deleted_at IS NULL""", p).fetchone()
        trash = conn.execute("SELECT count(*) AS n FROM items WHERE deleted_at IS NOT NULL").fetchone()["n"]
        spaces = conn.execute(
            f"""SELECT i.space_id, count(*) FILTER (WHERE {OPEN}) AS open, count(*) AS total
                  FROM items i WHERE i.deleted_at IS NULL GROUP BY i.space_id""").fetchall()
        tags = conn.execute(
            """SELECT t AS tag, count(*) AS n FROM items i, unnest(i.tags) t
                WHERE i.deleted_at IS NULL GROUP BY t ORDER BY n DESC, t LIMIT 50""").fetchall()
    return {"views": {**counts, "trash": trash},
            "spaces": {str(r["space_id"]): {"open": r["open"], "total": r["total"]} for r in spaces},
            "tags": tags}


@app.get("/items/{item_id}")
def get_item(item_id: UUID) -> dict:
    with pool.connection() as conn:
        row = conn.execute(
            f"""SELECT {ITEM_COLUMNS}, s.kind AS space_kind FROM items i JOIN spaces s ON s.id = i.space_id
                 WHERE i.id = %s""", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "item not found")
        row["completions"] = conn.execute(
            "SELECT done_at, due_was FROM completions WHERE item_id = %s ORDER BY done_at DESC LIMIT 20",
            (item_id,)).fetchall()
    return row


@app.get("/sync")
def pull_changes(since: datetime) -> dict:
    """Delta pull: everything changed after `since`, deletions included.
    Secured-space text comes back as ciphertext until the app unlocks it (milestone 5)."""
    with pool.connection() as conn:
        spaces = conn.execute(
            "SELECT id, name, kind, color, icon, sort_order, deleted_at FROM spaces WHERE updated_at > %s",
            (since,)).fetchall()
        items = conn.execute(
            f"SELECT {ITEM_COLUMNS} FROM items i WHERE i.updated_at > %s ORDER BY i.updated_at LIMIT 500", (since,)
        ).fetchall()
    return {"spaces": spaces, "items": items}


# -- writing items -----------------------------------------------------------------------------

def _clean_tags(tags: list[str]) -> list[str]:
    out: list[str] = []
    for t in tags:
        t = " ".join(t.strip().lstrip("#").split())[:40]
        if t and t.lower() not in (o.lower() for o in out):
            out.append(t)
    return out[:20]


@app.post("/items", status_code=201)
def upsert_item(item: ItemIn) -> dict:
    """Insert from a device outbox. A repeated send with the same device_id and client_id
    returns the existing row instead of making a duplicate. A link gets its preview read in the
    background (worker.archive_link)."""
    if item.rrule:
        try:
            item.rrule = repeat.validate(item.rrule)
        except ValueError as e:
            raise HTTPException(400, f"repeat rule: {e}")
    values = item.model_dump(exclude={"body"})
    values["tags"] = _clean_tags(item.tags)
    values["processing_state"] = "processing" if item.kind == "link" and item.source_url else "ready"
    with pool.connection() as conn, conn.transaction():
        space = conn.execute(
            "SELECT id, kind, wrapped_key FROM spaces WHERE id = %s AND deleted_at IS NULL", (item.space_id,)
        ).fetchone()
        if not space:
            raise HTTPException(404, "space not found")
        row = conn.execute(
            """
            INSERT INTO items (space_id, kind, client_id, device_id, title, source_url, status, flag,
                               priority, remind_at, remind_has_time, due_at, due_has_time, rrule, repeat_from,
                               tags, processing_state)
            VALUES (%(space_id)s, %(kind)s, %(client_id)s, %(device_id)s, %(title)s, %(source_url)s,
                    %(status)s, %(flag)s, %(priority)s, %(remind_at)s, %(remind_has_time)s, %(due_at)s,
                    %(due_has_time)s, %(rrule)s, %(repeat_from)s, %(tags)s, %(processing_state)s)
            ON CONFLICT (device_id, client_id) DO UPDATE SET updated_at = items.updated_at
            RETURNING id, (xmax = 0) AS created
            """,
            values,
        ).fetchone()
        if item.body is not None and row["created"]:
            body = item.body
            if space["kind"] == "secured":
                key = crypto.unwrap_space_key(str(space["id"]), space["wrapped_key"])
                body = crypto.encrypt_text(key, body, str(row["id"]))
            conn.execute("UPDATE items SET body = %s WHERE id = %s", (body, row["id"]))
        if row["created"] and values["processing_state"] == "processing":
            worker.archive_link.configure(connection=conn).defer(item_id=str(row["id"]))
        return {"id": row["id"], "created": row["created"]}


# Fields set as given (text fields are handled apart, for encryption).
_PLAIN = ("source_url", "flag", "priority", "remind_at", "remind_has_time", "due_at", "due_has_time", "rrule",
          "repeat_from", "tags", "space_id")


@app.patch("/items/{item_id}")
def update_item(item_id: UUID, patch: ItemPatch) -> dict:
    """Change an item: its text (a voice item's transcript, a note's body, the title), status,
    flag, priority, reminder, due date, repeat, tags or space. In a secured space the text is
    stored encrypted.

    Setting the transcript marks the item ready; if its transcription had not finished, the
    worker sees that and keeps the user's text (see worker.transcribe). Setting status "done"
    records a completion; on a repeating item it moves the dates on instead (app/repeat.py)."""
    fields = patch.model_dump(exclude_unset=True)
    tz = fields.pop("tz", None)
    if not fields:
        raise HTTPException(400, "nothing to change")
    if tz:
        _zone(tz)
    with pool.connection() as conn, conn.transaction():
        item = conn.execute(
            """SELECT i.id, i.kind, i.deleted_at, i.status, i.rrule, i.remind_at, i.due_at, i.repeat_from,
                      s.id AS space_id, s.kind AS space_kind, s.wrapped_key
                 FROM items i JOIN spaces s ON s.id = i.space_id WHERE i.id = %s FOR UPDATE OF i""",
            (item_id,)).fetchone()
        if not item or item["deleted_at"] is not None:
            raise HTTPException(404, "item not found")
        if "transcript" in fields and item["kind"] != "voice":
            raise HTTPException(400, "only voice items have a transcript")
        if fields.get("rrule"):
            try:
                fields["rrule"] = repeat.validate(fields["rrule"])
            except ValueError as e:
                raise HTTPException(400, f"repeat rule: {e}")
        if "tags" in fields:
            fields["tags"] = _clean_tags(fields["tags"] or [])
        if fields.get("space_id") is not None and fields["space_id"] != item["space_id"]:
            target = conn.execute("SELECT id, kind FROM spaces WHERE id = %s AND deleted_at IS NULL",
                                  (fields["space_id"],)).fetchone()
            if not target:
                raise HTTPException(404, "space not found")
            if "secured" in (target["kind"], item["space_kind"]):
                raise HTTPException(400, "items can't move into or out of a secured space yet")
        elif "space_id" in fields:
            fields.pop("space_id")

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

        status = fields.get("status")
        if status == "done" and item.get("status") != "done":
            rule = fields["rrule"] if "rrule" in fields else item.get("rrule")
            remind_at = fields["remind_at"] if "remind_at" in fields else item.get("remind_at")
            due_at = fields["due_at"] if "due_at" in fields else item.get("due_at")
            nxt = None
            if rule:
                done = conn.execute("SELECT count(*) AS n FROM completions WHERE item_id = %s", (item_id,)).fetchone()
                nxt = repeat.next_dates(rule, remind_at, due_at,
                                        fields.get("repeat_from", item.get("repeat_from")), done["n"] if done else 0, tz=tz)
            conn.execute("INSERT INTO completions (item_id, due_was) VALUES (%s, %s)", (item_id, due_at))
            if nxt:   # a repeat: stay open, on the next date
                fields["status"] = item["status"] if item.get("status") not in (None, "done", "archived") else "todo"
                fields["remind_at"], fields["due_at"] = nxt.remind_at, nxt.due_at
            else:
                sets.append("completed_at = now()")
        elif status is not None and status != "done":
            sets.append("completed_at = NULL")
        if "status" in fields:
            sets.append("status = %s")
            params.append(fields["status"])
        for name in _PLAIN:
            if name in fields:
                sets.append(f"{name} = %s")
                params.append(fields[name])

        row = conn.execute(
            f"UPDATE items SET {', '.join(sets)}, updated_at = now() WHERE id = %s "
            f"RETURNING {', '.join(ITEM_FIELDS)}",
            (*params, item_id)).fetchone()
    return row


@app.post("/items/{item_id}/restore")
def restore_item(item_id: UUID) -> dict:
    """Take an item back out of the trash."""
    with pool.connection() as conn:
        row = conn.execute(
            "UPDATE items SET deleted_at = NULL, updated_at = now() WHERE id = %s AND deleted_at IS NOT NULL RETURNING id",
            (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "not in the trash")
    return {"id": row["id"]}


@app.delete("/items/{item_id}", status_code=204)
def delete_item(item_id: UUID, forever: bool = False) -> None:
    """Move an item to the trash. With forever=true, an item already in the trash is erased for
    good, its file included."""
    with pool.connection() as conn:
        if not forever:
            conn.execute("UPDATE items SET deleted_at = now(), updated_at = now() WHERE id = %s AND deleted_at IS NULL",
                         (item_id,))
            return
        with conn.transaction():
            row = conn.execute("SELECT file_key FROM items WHERE id = %s AND deleted_at IS NOT NULL",
                               (item_id,)).fetchone()
            if not row:
                raise HTTPException(409, "only items in the trash can be erased")
            conn.execute("DELETE FROM completions WHERE item_id = %s", (item_id,))
            conn.execute("DELETE FROM items WHERE id = %s", (item_id,))
    if row["file_key"]:
        try:
            storage.delete(row["file_key"])
        except Exception:   # the row is gone; a stray file is harmless
            pass


@app.websocket("/live")
async def live_transcription(ws: WebSocket, language: str | None = None, sample_rate: int = 16000,
                             model: str | None = None) -> None:
    """Live speech to text, relayed to indic-speak (see app/live.py). The web app reaches it
    at /api/live. `model` is a model reference ("<provider id>:<model>") of an indic-speak
    provider; left out, the default live model from Settings, else ASR_WORKER_URL."""
    if not _ws_signed_in(ws):
        await ws.accept()
        await ws.send_json({"type": "error", "code": "unauthorized", "message": "Sign in (or unlock) to use live text."})
        await ws.close(code=1008)
        return
    try:
        base, model_id = _live_target(model)
        url = live.upstream_url(base, language, sample_rate, model_id)
    except ValueError as e:
        await ws.accept()
        await ws.send_json({"type": "error", "code": "bad_request", "message": str(e)})
        await ws.close(code=1008)
        return
    await live.relay(ws, url)


def _ws_signed_in(ws: WebSocket) -> bool:
    auth_header = ws.headers.get("authorization", "")
    token = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ws.cookies.get(auth.COOKIE)
    return auth.authenticate_ws(token) is not None


def _live_target(model: str | None) -> tuple[str, str]:
    """indic-speak's address and the model id for live text. Raises ValueError."""
    try:
        with pool.connection() as conn:
            found = ai.resolve(conn, model, "live")
    except HTTPException as e:
        raise ValueError(e.detail)
    if not found:
        return settings.asr_worker_url, "auto"
    provider, model_id = found
    if provider.kind != "indic-speak":
        raise ValueError(f"{provider.name} can't do live text; pick an indic-speak model")
    return provider.base_url, model_id


# -- files ---------------------------------------------------------------------------------------

# Upload states after which a resend of the same file changes nothing.
_SETTLED = ("processing", "ready", "failed")
_PREFIX = {"voice": "audio", "image": "images", "file": "files"}


def _purpose(kind: str) -> str:
    return "audio" if kind == "voice" else "file"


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
    model: str | None = Form(None),       # speech model reference; the default recording model if left out
) -> dict:
    """Make a voice item from a recording and queue its transcription (see upload_file)."""
    return _upload(response, "voice", space_id, device_id, client_id, file, title, language, transcript, None, model)


@app.post("/items/upload", status_code=201)
def upload_file(
    response: Response,
    space_id: UUID = Form(...),
    device_id: str = Form(...),
    client_id: str = Form(...),
    file: UploadFile = File(...),
    kind: Literal["voice", "image", "file"] | None = Form(None),  # guessed from the file's type if left out
    title: str | None = Form(None),
    language: str | None = Form(None),
    transcript: str | None = Form(None),
    body: str | None = Form(None),       # a note to go with an image or file
    model: str | None = Form(None),      # speech model reference for a recording ("<provider id>:<model>")
) -> dict:
    """Make an item from an uploaded file: a voice recording (transcribed by the worker), an image
    or any other file.

    With `transcript` (live mode: the user watched and corrected the text before saving) a voice
    item is stored ready with that text and no transcription is queued.

    Safe to resend from a device outbox: device_id + client_id name one item. A resend after
    the upload went through returns the same item (200) without storing or queueing again.
    The file goes to object storage; in a secured space it is encrypted with the space's key first."""
    if kind is None:
        ctype = (file.content_type or "").split(";")[0].lower()
        kind = "voice" if ctype.startswith("audio/") else "image" if ctype.startswith("image/") else "file"
    return _upload(response, kind, space_id, device_id, client_id, file, title, language, transcript, body, model)


def _upload(response: Response, kind: str, space_id: UUID, device_id: str, client_id: str, file: UploadFile,
            title: str | None, language: str | None, transcript: str | None, body: str | None,
            model: str | None = None) -> dict:
    if language is not None and not _LANGUAGE.match(language):
        raise HTTPException(400, "language must be a language code such as en or te")
    if model:
        ai.split_ref(model)
    data = file.file.read(settings.max_upload_mb * 1024 * 1024 + 1)
    if not data:
        raise HTTPException(400, "the file is empty")
    if len(data) > settings.max_upload_mb * 1024 * 1024:
        raise HTTPException(413, f"the file is larger than {settings.max_upload_mb} MB")
    file_name = PurePosixPath((file.filename or "").replace("\\", "/")).name[:200] or None
    file_type = (file.content_type or "application/octet-stream")[:100]

    with pool.connection() as conn:
        space = conn.execute(
            "SELECT id, kind, wrapped_key FROM spaces WHERE id = %s AND deleted_at IS NULL", (space_id,)
        ).fetchone()
        if not space:
            raise HTTPException(404, "space not found")
        item = conn.execute(
            """
            INSERT INTO items (space_id, kind, client_id, device_id, title, language, processing_state,
                               file_name, file_type, file_size, asr_model)
            VALUES (%s, %s, %s, %s, %s, %s, 'uploading', %s, %s, %s, %s)
            ON CONFLICT (device_id, client_id) DO UPDATE SET updated_at = items.updated_at
            RETURNING id, space_id, kind, file_key, processing_state, deleted_at, (xmax = 0) AS created
            """,
            (space_id, kind, client_id, device_id, title, language, file_name, file_type, len(data),
             model if kind == "voice" else None),
        ).fetchone()
    item_id = str(item["id"])
    if item["kind"] != kind or item["space_id"] != space["id"]:
        raise HTTPException(409, "this device_id and client_id already name a different item")
    if item["deleted_at"] is not None or (item["file_key"] and item["processing_state"] in _SETTLED):
        response.status_code = 200
        return {"id": item["id"], "created": False, "processing_state": item["processing_state"]}

    key = None
    if space["kind"] == "secured":
        key = crypto.unwrap_space_key(str(space["id"]), space["wrapped_key"])
        data = crypto.encrypt_bytes(key, data, item_id, _purpose(kind))
    file_key = f"{_PREFIX[kind]}/{item_id}{_audio_suffix(file.filename, file.content_type)}"
    storage.put_bytes(file_key, data, file_type)

    if kind != "voice":
        note = body.strip() if body and body.strip() else None
        if note and key is not None:
            note = crypto.encrypt_text(key, note, item_id)
        if not _store_file(item_id, file_key, note):
            response.status_code = 200
        return {"id": item["id"], "created": bool(item["created"]), "processing_state": "ready"}
    if transcript is not None and transcript.strip():
        text = transcript.strip()
        if key is not None:
            text = crypto.encrypt_text(key, text, item_id)
        if not _store_transcript(item_id, file_key, text):
            response.status_code = 200
        return {"id": item["id"], "created": bool(item["created"]), "processing_state": "ready"}
    if not _queue_transcribe(item_id, file_key):
        response.status_code = 200   # a concurrent resend got there first
    return {"id": item["id"], "created": bool(item["created"]), "processing_state": "processing"}


def _store_file(item_id: str, file_key: str, body: str | None) -> bool:
    """Point an image or file item at its stored file, ready. Returns whether this call did it."""
    with pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT processing_state FROM items WHERE id = %s FOR UPDATE", (item_id,)).fetchone()
        if row["processing_state"] in _SETTLED:
            return False
        conn.execute(
            """UPDATE items SET file_key = %s, body = coalesce(%s, body), processing_state = 'ready',
                      updated_at = now() WHERE id = %s""",
            (file_key, body, item_id))
        return True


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


@app.post("/items/{item_id}/retry")
def retry_item(item_id: UUID) -> dict:
    """Run a failed voice transcription or link preview again."""
    with pool.connection() as conn, conn.transaction():
        item = conn.execute(
            "SELECT id, kind, file_key, processing_state FROM items WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
            (item_id,)).fetchone()
        if not item:
            raise HTTPException(404, "item not found")
        if item["kind"] == "voice" and item["file_key"]:
            conn.execute("UPDATE items SET processing_state = 'processing', updated_at = now() WHERE id = %s", (item_id,))
            worker.transcribe.configure(connection=conn).defer(item_id=str(item_id))
        elif item["kind"] == "link":
            conn.execute("UPDATE items SET processing_state = 'processing', updated_at = now() WHERE id = %s", (item_id,))
            worker.archive_link.configure(connection=conn).defer(item_id=str(item_id))
        else:
            raise HTTPException(400, "nothing to run again for this item")
    return {"id": item_id, "processing_state": "processing"}


_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")


@app.get("/items/{item_id}/file")
def item_file(item_id: UUID, request: Request, download: bool = False,
              range_header: str | None = Header(None, alias="range")) -> Response:
    """The item's file (a recording, image or attachment), decrypted when it is in a secured space.
    Answers byte ranges, which Safari needs to play audio."""
    with pool.connection() as conn:
        item = conn.execute(
            """SELECT i.id, i.kind, i.file_key, i.file_name, i.file_type, s.id AS space_id, s.kind AS space_kind,
                      s.wrapped_key
                 FROM items i JOIN spaces s ON s.id = i.space_id WHERE i.id = %s""", (item_id,)).fetchone()
    if not item or not item["file_key"]:
        raise HTTPException(404, "no file")
    if request.headers.get("if-none-match") == f'"{item["file_key"]}"':
        return Response(status_code=304)
    data = storage.get_bytes(item["file_key"])
    if item["space_kind"] == "secured":
        key = crypto.unwrap_space_key(str(item["space_id"]), bytes(item["wrapped_key"]))
        data = crypto.decrypt_bytes(key, data, str(item_id), _purpose(item["kind"]))
    ctype = item["file_type"] or mimetypes.guess_type(item["file_key"])[0] or "application/octet-stream"
    name = item["file_name"] or PurePosixPath(item["file_key"]).name
    headers = {
        "accept-ranges": "bytes",
        "etag": f'"{item["file_key"]}"',
        "cache-control": "private, max-age=86400",
        "content-disposition": f"{'attachment' if download else 'inline'}; filename*=UTF-8''{_quote(name)}",
        "x-content-type-options": "nosniff",
    }
    # Never let an uploaded HTML or SVG file run as a page on this origin.
    if not download and (ctype.startswith("text/html") or "svg" in ctype or "xml" in ctype or "javascript" in ctype):
        headers["content-security-policy"] = "sandbox"
    m = _RANGE.match(range_header or "")
    if m and (m.group(1) or m.group(2)):
        size = len(data)
        if m.group(1):
            start, end = int(m.group(1)), int(m.group(2)) if m.group(2) else size - 1
        else:
            start, end = max(0, size - int(m.group(2))), size - 1
        end = min(end, size - 1)
        if start > end:
            return Response(status_code=416, headers={"content-range": f"bytes */{size}"})
        headers["content-range"] = f"bytes {start}-{end}/{size}"
        return Response(data[start:end + 1], status_code=206, media_type=ctype, headers=headers)
    return Response(data, media_type=ctype, headers=headers)


def _quote(name: str) -> str:
    return quote(name, safe="")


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

