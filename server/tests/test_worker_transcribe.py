import base64
import contextlib
import datetime
import os
from types import SimpleNamespace

os.environ.setdefault("DATABASE_URL", "postgresql://unused")
os.environ["MASTER_KEY"] = base64.b64encode(os.urandom(32)).decode()

import pytest  # noqa: E402

from app import asr_client, crypto, worker  # noqa: E402


class FakeConn:
    def __init__(self, item):
        self.item, self.updates = item, []

    def execute(self, sql, params):
        if sql.lstrip().startswith("SELECT"):
            return SimpleNamespace(fetchone=lambda: self.item)
        self.updates.append((" ".join(sql.split()), params))


def setup(monkeypatch, space_kind="normal", attempts=0, result=None, error=None):
    wrapped = crypto.new_wrapped_space_key("space-1") if space_kind == "secured" else None
    conn = FakeConn({"id": "item-1", "kind": "voice", "file_key": "voice/item-1.m4a", "language": None,
                     "deleted_at": None, "space_id": "space-1", "space_kind": space_kind, "wrapped_key": wrapped})
    monkeypatch.setattr(worker, "_conn", lambda: contextlib.nullcontext(conn))
    stored = b"audio"
    if wrapped:   # secured spaces keep their audio encrypted
        stored = crypto.encrypt_bytes(crypto.unwrap_space_key("space-1", wrapped), b"audio", "item-1", "audio")
    monkeypatch.setattr(worker.storage, "get_bytes", lambda key: stored)
    monkeypatch.setattr(worker.settings, "asr_worker_url", "http://asr")
    conn.sent = []

    def fake_transcribe(url, audio, **kw):
        conn.sent.append(audio)
        if error:
            raise error
        return result or asr_client.Transcript(text="hello", language="en", duration=1.0, model="w", route="detected:en")

    monkeypatch.setattr(worker.asr_client, "transcribe", fake_transcribe)
    fn = getattr(worker.transcribe, "func", worker.transcribe)
    return conn, wrapped, lambda: fn(SimpleNamespace(job=SimpleNamespace(attempts=attempts)), "item-1")


def states(conn):
    return [p[0] for sql, p in conn.updates if "processing_state = %s" in sql]


def test_stores_transcript(monkeypatch):
    conn, _, run = setup(monkeypatch)
    run()
    assert states(conn) == ["processing"]
    assert conn.updates[-1][1] == ("hello", "en", "item-1") and "'ready'" in conn.updates[-1][0]


def test_secured_space_is_encrypted(monkeypatch):
    conn, wrapped, run = setup(monkeypatch, space_kind="secured")
    run()
    assert conn.sent == [b"audio"]   # decrypted before it goes to indic-speak
    stored = conn.updates[-1][1][0]
    assert stored != "hello"
    assert crypto.decrypt_text(crypto.unwrap_space_key("space-1", wrapped), stored, "item-1") == "hello"


def test_retryable_error_raises_and_keeps_processing(monkeypatch):
    conn, _, run = setup(monkeypatch, error=asr_client.AsrError("mac asleep", retryable=True))
    with pytest.raises(asr_client.AsrError):
        run()
    assert states(conn) == ["processing"]


def test_last_attempt_marks_failed(monkeypatch):
    conn, _, run = setup(monkeypatch, attempts=worker.TRANSCRIBE_RETRIES,
                         error=asr_client.AsrError("mac asleep", retryable=True))
    with pytest.raises(asr_client.AsrError):
        run()
    assert states(conn) == ["processing", "failed"]


def test_second_to_last_attempt_keeps_processing(monkeypatch):
    conn, _, run = setup(monkeypatch, attempts=worker.TRANSCRIBE_RETRIES - 1,
                         error=asr_client.AsrError("mac asleep", retryable=True))
    with pytest.raises(asr_client.AsrError):
        run()
    assert states(conn) == ["processing"]


def test_last_attempt_matches_procrastinate():
    """_is_last_attempt must agree with when Procrastinate's own strategy stops retrying."""
    for attempts in range(worker.TRANSCRIBE_RETRIES + 2):
        job = SimpleNamespace(attempts=attempts)
        gives_up = worker.TRANSCRIBE_RETRY.get_retry_decision(exception=RuntimeError(), job=job) is None
        assert worker._is_last_attempt(SimpleNamespace(job=job)) == gives_up, attempts


def test_retry_waits_match_docs():
    """deploy/mac-studio-worker.md promises retries after 1, 11, 21, 31 and 41 minutes."""
    minutes = []
    for attempts in range(worker.TRANSCRIBE_RETRIES):
        before = datetime.datetime.now(tz=datetime.UTC)
        decision = worker.TRANSCRIBE_RETRY.get_retry_decision(exception=RuntimeError(), job=SimpleNamespace(attempts=attempts))
        minutes.append(round((decision.retry_at - before).total_seconds() / 60))
    assert minutes == [1, 11, 21, 31, 41]


def test_bad_audio_fails_without_retry(monkeypatch):
    conn, _, run = setup(monkeypatch, error=asr_client.AsrError("corrupt", retryable=False))
    run()
    assert states(conn) == ["processing", "failed"]


def test_skips_item_the_user_already_transcribed(monkeypatch):
    conn, _, run = setup(monkeypatch)
    conn.item["processing_state"] = "ready"     # set through PATCH /items while queued
    run()
    assert conn.sent == [] and conn.updates == []


def test_never_overwrites_a_ready_item(monkeypatch):
    conn, _, run = setup(monkeypatch)
    run()
    assert all("processing_state <> 'ready'" in sql for sql, _ in conn.updates)
