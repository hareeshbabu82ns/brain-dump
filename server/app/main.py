from contextlib import asynccontextmanager
from datetime import datetime
from uuid import UUID

from fastapi import FastAPI, HTTPException

from . import crypto
from .db import migrate, pool
from .schemas import ItemIn, SpaceIn


@asynccontextmanager
async def lifespan(_: FastAPI):
    pool.open()
    migrate()
    yield
    pool.close()


app = FastAPI(title="Brain dump", lifespan=lifespan)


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


@app.delete("/items/{item_id}", status_code=204)
def delete_item(item_id: UUID) -> None:
    with pool.connection() as conn:
        conn.execute("UPDATE items SET deleted_at = now(), updated_at = now() WHERE id = %s", (item_id,))
