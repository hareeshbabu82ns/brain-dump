"""Background jobs (Procrastinate on Postgres): transcribe and archive_link (link previews).
OCR and the full-page archive are milestone 4.

Routing plan:
- Mac Studio (native, ASR_WORKER_URL / OLLAMA_URL): Indic speech to text, MLX Whisper,
  larger Ollama models for tags and summaries.
- kasm (NVIDIA containers, optional): IndicConformer, Whisper int8, bge-m3 embeddings.
Jobs wait in the queue while a worker is off.
"""
import logging

import procrastinate

import json

from fastapi import HTTPException

from . import ai, asr_client, crypto, db, linkmeta, storage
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
            """SELECT i.id::text AS id, i.kind, i.file_key, i.language, i.deleted_at, i.processing_state, i.asr_model,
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
        target = _speech_target(conn, item)

    key = None
    if item["space_kind"] == "secured":
        key = crypto.unwrap_space_key(item["space_id"], bytes(item["wrapped_key"]))

    try:
        audio = storage.get_bytes(item["file_key"])
        if key is not None:   # audio in a secured space is stored encrypted (see main.upload_audio)
            audio = crypto.decrypt_bytes(key, audio, item_id, "audio")
        filename = item["file_key"].rsplit("/", 1)[-1]
        if target:
            provider, model = target
            result = ai.transcribe(provider, model, audio, filename, item["language"], settings.asr_timeout_seconds)
        else:
            result = asr_client.transcribe(settings.asr_worker_url, audio, filename=filename,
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


def _speech_target(conn, item):
    """The provider and model for this recording: the one picked when it was made, else the
    default recording model from Settings, else None (ASR_WORKER_URL with model auto)."""
    try:
        return ai.resolve(conn, item.get("asr_model"), "record")
    except HTTPException as e:
        log.warning("transcribe: item %s: model %s unusable (%s); using the default", item["id"], item.get("asr_model"), e.detail)
        try:
            return ai.resolve(conn, None, "record")
        except HTTPException:
            return None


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


LINK_RETRY = procrastinate.RetryStrategy(max_attempts=3, wait=30, exponential_wait=2)


@queue.task(name="archive_link", queue="web", retry=LINK_RETRY, pass_context=True)
def archive_link(context, item_id: str) -> None:
    """Read a link's preview (title, description, image, site) and store it on the item.

    The item's own title is set from the page when the user gave none. Secured spaces are
    skipped: the preview would sit in the database unencrypted. The full-page archive
    (Playwright) is still milestone 4."""
    with _conn() as conn:
        item = conn.execute(
            """SELECT i.source_url, i.title, i.deleted_at, s.kind AS space_kind
                 FROM items i JOIN spaces s ON s.id = i.space_id WHERE i.id = %s""", (item_id,)).fetchone()
    if item is None or item["deleted_at"] is not None:
        return
    if item["space_kind"] == "secured" or not item["source_url"]:
        with _conn() as conn:
            _set_state(conn, item_id, "ready")
        return
    try:
        meta = linkmeta.fetch(item["source_url"])
    except Exception as e:
        attempts = getattr(getattr(context, "job", None), "attempts", 0) or 0
        if attempts >= 2 or isinstance(e, ValueError):
            log.warning("archive_link: item %s: %s", item_id, e)
            with _conn() as conn:
                _set_state(conn, item_id, "failed")
            return
        raise
    with _conn() as conn:
        conn.execute(
            """UPDATE items SET link_meta = %s, title = coalesce(title, %s), processing_state = 'ready',
                      updated_at = now() WHERE id = %s""",
            (json.dumps(meta), meta.get("title"), item_id))
    log.info("archive_link: item %s: %s", item_id, meta.get("title"))


@queue.task(name="ocr", queue="ocr", retry=3)
def ocr(item_id: str) -> None:
    raise NotImplementedError("milestone 4: reuse hocr / Docling")
