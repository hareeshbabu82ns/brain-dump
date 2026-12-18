"""Background jobs (Procrastinate on Postgres). transcribe is done; the rest is milestone 4.

Routing plan:
- Mac Studio (native, ASR_WORKER_URL / OLLAMA_URL): Indic speech to text, MLX Whisper,
  larger Ollama models for tags and summaries.
- kasm (NVIDIA containers, optional): IndicConformer, Whisper int8, bge-m3 embeddings.
Jobs wait in the queue while a worker is off.
"""
import logging

import procrastinate

from . import asr_client, crypto, db, storage
from .config import settings

log = logging.getLogger("worker")

queue = procrastinate.App(connector=procrastinate.PsycopgConnector(conninfo=settings.database_url))


TRANSCRIBE_RETRIES = 5
# Waits 1, 11, 21, 31, 41 minutes between tries (about 1 h 45 in all) to ride out the Mac sleeping.
TRANSCRIBE_RETRY = procrastinate.RetryStrategy(max_attempts=TRANSCRIBE_RETRIES, wait=60, linear_wait=600)


@queue.task(name="transcribe", queue="speech", retry=TRANSCRIBE_RETRY, pass_context=True)
def transcribe(context, item_id: str) -> None:
    """Send a voice item's audio to indic-speak (ASR_WORKER_URL) and store the transcript.

    The item's `language`, when the client set one, is passed as a hint; otherwise
    indic-speak detects it. Code-mixed Telugu/English is handled there. In secured spaces
    the transcript is stored encrypted. When the Mac is off the job fails as retryable and
    Procrastinate tries again later; the item stays in `processing` until the last try.
    """
    with _conn() as conn:
        item = conn.execute(
            """SELECT i.id::text AS id, i.kind, i.file_key, i.language, i.deleted_at, i.processing_state,
                      s.id::text AS space_id, s.kind AS space_kind, s.wrapped_key
                 FROM items i JOIN spaces s ON s.id = i.space_id WHERE i.id = %s""",
            (item_id,)).fetchone()
        if item is None or item["deleted_at"] is not None:
            return
        if item["kind"] != "voice" or not item["file_key"]:
            log.warning("transcribe: item %s is not a voice item with audio; skipping", item_id)
            return
        if item.get("processing_state") == "ready":   # the user already set the text (PATCH /items)
            log.info("transcribe: item %s already has its transcript; skipping", item_id)
            return
        _set_state(conn, item_id, "processing")

    key = None
    if item["space_kind"] == "secured":
        key = crypto.unwrap_space_key(item["space_id"], bytes(item["wrapped_key"]))

    try:
        audio = storage.get_bytes(item["file_key"])
        if key is not None:   # audio in a secured space is stored encrypted (see main.upload_audio)
            audio = crypto.decrypt_bytes(key, audio, item_id, "audio")
        result = asr_client.transcribe(settings.asr_worker_url, audio, filename=item["file_key"].rsplit("/", 1)[-1],
                                       language=item["language"], timeout_s=settings.asr_timeout_seconds)
    except Exception as e:
        retryable = getattr(e, "retryable", True)
        if not retryable or _is_last_attempt(context):
            with _conn() as conn:
                _set_state(conn, item_id, "failed")
        if not retryable:
            log.error("transcribe: item %s failed for good: %s", item_id, e)
            return
        raise

    text = result.text
    if key is not None:
        text = crypto.encrypt_text(key, text, item_id)
    with _conn() as conn:
        conn.execute(
            """UPDATE items SET transcript = %s, language = %s, processing_state = 'ready', updated_at = now()
                WHERE id = %s AND processing_state <> 'ready'""",
            (text, result.language, item_id))
    log.info("transcribe: item %s done (%s, %s, %.1f s audio)", item_id, result.model, result.route, result.duration)


def _is_last_attempt(context) -> bool:
    """True on the try after which Procrastinate gives up.

    job.attempts counts earlier failed tries (0 on the first run), and RetryStrategy stops
    retrying once it reaches max_attempts: 5 retries means 6 tries, the last with attempts == 5.
    """
    attempts = getattr(getattr(context, "job", None), "attempts", 0) or 0
    return attempts >= TRANSCRIBE_RETRIES


def _conn():
    """The worker runs as its own process (procrastinate worker), so open the pool on first use."""
    if db.pool.closed:
        db.pool.open()
    return db.pool.connection()


def _set_state(conn, item_id: str, state: str) -> None:
    # Never take a ready item back: the user may have set its transcript meanwhile.
    conn.execute("UPDATE items SET processing_state = %s, updated_at = now() WHERE id = %s AND processing_state <> 'ready'",
                 (state, item_id))


@queue.task(name="archive_link", queue="web", retry=3)
def archive_link(item_id: str) -> None:
    raise NotImplementedError("milestone 4")


@queue.task(name="ocr", queue="ocr", retry=3)
def ocr(item_id: str) -> None:
    raise NotImplementedError("milestone 4: reuse hocr / Docling")
