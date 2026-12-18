"""Live mode (WebSocket relay, uploads that carry their own transcript) and editing a saved
item's text. No database or object store: both are faked."""
import base64
import contextlib
import json
import os
import threading
import uuid
from types import SimpleNamespace

os.environ.setdefault("DATABASE_URL", "postgresql://unused")
os.environ["MASTER_KEY"] = base64.b64encode(os.urandom(32)).decode()

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from websockets.sync.server import serve  # noqa: E402

from app import crypto, live, main  # noqa: E402

SPACE = uuid.uuid4()
ITEM = uuid.uuid4()


class FakeConn:
    """Answers the queries main.py makes, by what they look like, and records every statement."""

    def __init__(self, space_kind="normal", item_kind="voice", state="uploading"):
        self.wrapped = crypto.new_wrapped_space_key(str(SPACE)) if space_kind == "secured" else None
        self.space = {"id": SPACE, "kind": space_kind, "wrapped_key": self.wrapped}
        self.item = {"id": ITEM, "space_id": SPACE, "kind": item_kind, "file_key": None,
                     "processing_state": state, "deleted_at": None, "created": True,
                     "space_kind": space_kind, "wrapped_key": self.wrapped}
        self.sql = []

    def execute(self, sql, params=()):
        flat = " ".join(sql.split())
        self.sql.append((flat, params))
        if "FROM spaces WHERE id" in flat:
            row = self.space
        elif flat.startswith("INSERT INTO items"):
            row = self.item
        elif "FROM items i JOIN spaces s" in flat:
            row = self.item
        elif "FOR UPDATE" in flat:
            row = {"processing_state": self.item["processing_state"]}
        elif "RETURNING" in flat:
            row = {"id": ITEM, "processing_state": "ready", "updated_at": "now"}
        else:
            row = None
        return SimpleNamespace(fetchone=lambda: row)

    def transaction(self):
        return contextlib.nullcontext()

    def updates(self):
        return [(s, p) for s, p in self.sql if s.startswith("UPDATE items")]

    def key(self):
        return crypto.unwrap_space_key(str(SPACE), self.wrapped)


@pytest.fixture
def api(monkeypatch):
    def make(**kw):
        conn = FakeConn(**kw)
        monkeypatch.setattr(main, "pool", SimpleNamespace(connection=lambda: contextlib.nullcontext(conn)))
        conn.stored = {}
        monkeypatch.setattr(main.storage, "put_bytes", lambda k, d, t: conn.stored.__setitem__(k, d))
        conn.queued = []
        monkeypatch.setattr(main, "_queue_transcribe", lambda item_id, key: conn.queued.append(item_id) or True)
        return conn, TestClient(main.app)
    return make


def upload(client, **extra):
    data = {"space_id": str(SPACE), "device_id": "web-1", "client_id": "c-1", **extra}
    return client.post("/items/audio", data=data, files={"file": ("rec.webm", b"audio", "audio/webm")})


# -- uploads with a client transcript ------------------------------------------------------
def test_upload_with_transcript_is_ready_and_not_queued(api):
    conn, client = api()
    res = upload(client, transcript="  call the plumber  ", language="en")
    assert res.status_code == 201 and res.json()["processing_state"] == "ready"
    assert conn.queued == []
    sql, params = conn.updates()[-1]
    assert "transcript = %s" in sql and "'ready'" in sql
    assert params == (f"audio/{ITEM}.webm", "call the plumber", str(ITEM))
    assert conn.stored == {f"audio/{ITEM}.webm": b"audio"}     # the audio is kept too


def test_upload_with_transcript_in_secured_space_is_encrypted(api):
    conn, client = api(space_kind="secured")
    assert upload(client, transcript="secret plan").status_code == 201
    stored = conn.updates()[-1][1][1]
    assert stored != "secret plan"
    assert crypto.decrypt_text(conn.key(), stored, str(ITEM)) == "secret plan"


def test_blank_transcript_falls_back_to_speech_to_text(api):
    conn, client = api()
    res = upload(client, transcript="   ")
    assert res.json()["processing_state"] == "processing" and conn.queued == [str(ITEM)]


def test_resend_after_save_changes_nothing(api):
    conn, client = api()
    conn.item.update(file_key="audio/x.webm", processing_state="ready", created=False)
    res = upload(client, transcript="again")
    assert res.status_code == 200 and conn.updates() == [] and conn.stored == {}


# -- editing ---------------------------------------------------------------------------------
def test_patch_transcript_sets_ready(api):
    conn, client = api(state="processing")
    res = client.patch(f"/items/{ITEM}", json={"transcript": "fixed text"})
    assert res.status_code == 200
    sql, params = conn.updates()[-1]
    assert "transcript = %s" in sql and "processing_state = 'ready'" in sql
    assert params == ("fixed text", ITEM)


def test_patch_in_secured_space_is_encrypted(api):
    conn, client = api(space_kind="secured", state="ready")
    client.patch(f"/items/{ITEM}", json={"transcript": "private", "title": "t"})
    sql, params = conn.updates()[-1]
    assert params[0] == "t"                                     # titles stay plain, as on insert
    assert crypto.decrypt_text(conn.key(), params[1], str(ITEM)) == "private"


def test_patch_body_of_a_note(api):
    conn, client = api(item_kind="text", state="pending")
    client.patch(f"/items/{ITEM}", json={"body": "new"})
    sql, params = conn.updates()[-1]
    assert "body = %s" in sql and "processing_state =" not in sql and params == ("new", ITEM)


def test_patch_rejects_transcript_on_a_note_and_empty_patch(api):
    _, client = api(item_kind="text")
    assert client.patch(f"/items/{ITEM}", json={"transcript": "x"}).status_code == 400
    assert client.patch(f"/items/{ITEM}", json={}).status_code == 400


def test_patch_missing_item(api):
    conn, client = api()
    conn.item["deleted_at"] = "yesterday"
    assert client.patch(f"/items/{ITEM}", json={"transcript": "x"}).status_code == 404


# -- live relay --------------------------------------------------------------------------------
def test_upstream_url():
    assert live.upstream_url("http://host.docker.internal:8100", "te", 16000) == (
        "ws://host.docker.internal:8100/v1/audio/transcriptions/stream"
        "?model=auto&language=te&format=pcm16&sample_rate=16000")
    assert live.upstream_url("https://mac:8100/", None, 48000).startswith("wss://mac:8100/v1/audio/")
    assert "language=auto" in live.upstream_url("http://mac:8100", "", 16000)
    for bad in [("", "en", 16000), ("http://m", "te&x=1", 16000), ("http://m", "en", 100), ("ftp://m", "en", 16000)]:
        with pytest.raises(ValueError):
            live.upstream_url(*bad)


@pytest.fixture
def fake_indic_speak():
    """A stand-in for indic-speak's live endpoint: echoes byte counts, finishes on stop."""
    seen = {}

    def handler(ws):
        seen["path"] = ws.request.path
        ws.send(json.dumps({"type": "ready"}))
        total = 0
        for msg in ws:
            if isinstance(msg, bytes):
                total += len(msg)
                ws.send(json.dumps({"type": "partial", "text": f"{total} bytes"}))
            elif json.loads(msg).get("type") == "stop":
                ws.send(json.dumps({"type": "final", "text": "hello world"}))
                ws.send(json.dumps({"type": "done", "text": "hello world"}))
                return

    with serve(handler, "127.0.0.1", 0) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        yield f"http://127.0.0.1:{server.socket.getsockname()[1]}", seen
        server.shutdown()


@pytest.fixture(autouse=True)
def no_saved_live_model(monkeypatch):
    """No database here: live text uses ASR_WORKER_URL, as with no model picked in Settings."""
    monkeypatch.setattr(main, "_live_target", lambda model: (main.settings.asr_worker_url, "auto"))


def test_live_relays_both_ways(monkeypatch, fake_indic_speak):
    url, seen = fake_indic_speak
    monkeypatch.setattr(main.settings, "asr_worker_url", url)
    with TestClient(main.app).websocket_connect("/live?language=te&sample_rate=16000") as ws:
        assert ws.receive_json() == {"type": "ready"}
        ws.send_bytes(b"\x00\x01" * 800)
        assert ws.receive_json() == {"type": "partial", "text": "1600 bytes"}
        ws.send_text(json.dumps({"type": "stop"}))
        assert ws.receive_json()["type"] == "final"
        assert ws.receive_json() == {"type": "done", "text": "hello world"}
    assert seen["path"] == "/v1/audio/transcriptions/stream?model=auto&language=te&format=pcm16&sample_rate=16000"


def test_live_reports_unreachable_speech_to_text(monkeypatch):
    monkeypatch.setattr(main.settings, "asr_worker_url", "http://127.0.0.1:9")
    with TestClient(main.app).websocket_connect("/live?language=en") as ws:
        msg = ws.receive_json()
    assert msg["type"] == "error" and msg["code"] == "unavailable"


def test_live_rejects_bad_language(monkeypatch):
    monkeypatch.setattr(main.settings, "asr_worker_url", "http://127.0.0.1:9")
    with TestClient(main.app).websocket_connect("/live?language=../x") as ws:
        assert ws.receive_json()["code"] == "bad_request"
