"""Live speech to text: a WebSocket relay between the web app and indic-speak.

Phones reach only the web app, and indic-speak stays on the LAN (ASR_WORKER_URL), so the
browser opens /api/live on the web app (web/start.mjs forwards the upgrade here) and this
relays frames both ways to indic-speak's /v1/audio/transcriptions/stream. Only known query
parameters are passed on. Nothing is stored here: the client saves the item, with its
edited transcript, through POST /items/audio once the user is happy with the text.
"""
from __future__ import annotations

import asyncio
import logging
import re
from urllib.parse import urlencode, urlsplit, urlunsplit

import websockets
from fastapi import WebSocket, WebSocketDisconnect

log = logging.getLogger("live")

STREAM_PATH = "/v1/audio/transcriptions/stream"
_LANGUAGE = re.compile(r"^([a-z]{2,3}|auto)$")
_MODEL = re.compile(r"^[A-Za-z0-9._:/@+-]{1,120}$")


def upstream_url(asr_worker_url: str, language: str | None, sample_rate: int, model: str = "auto") -> str:
    """ws(s):// URL of indic-speak's live endpoint for ASR_WORKER_URL (http(s)://host:port)."""
    if not asr_worker_url:
        raise ValueError("ASR_WORKER_URL is not set")
    if language is not None and language != "" and not _LANGUAGE.match(language):
        raise ValueError("language must be a language code such as en or te")
    if not 8000 <= sample_rate <= 96000:
        raise ValueError("sample_rate must be 8000 to 96000")
    parts = urlsplit(asr_worker_url)
    scheme = {"http": "ws", "https": "wss", "ws": "ws", "wss": "wss"}.get(parts.scheme)
    if scheme is None:
        raise ValueError("ASR_WORKER_URL must be an http(s) URL")
    if not _MODEL.match(model or "auto"):
        raise ValueError("model must be a model id")
    query = urlencode({"model": model or "auto", "language": language or "auto", "format": "pcm16",
                       "sample_rate": sample_rate})
    return urlunsplit((scheme, parts.netloc, parts.path.rstrip("/") + STREAM_PATH, query, ""))


async def relay(client: WebSocket, url: str) -> None:
    """Accept `client`, connect to `url`, and pass messages both ways until either side ends."""
    await client.accept()
    try:
        upstream = await websockets.connect(url, max_size=None, open_timeout=5, ping_interval=20)
    except Exception as e:
        log.warning("live: cannot reach speech to text at %s: %s", url.split("?")[0], e)
        await client.send_json({"type": "error", "code": "unavailable",
                                "message": "Speech to text is not reachable right now. Record instead."})
        await client.close(code=1011)
        return

    async def to_upstream():
        while True:
            msg = await client.receive()
            if msg["type"] == "websocket.disconnect":
                return
            if msg.get("bytes") is not None:
                await upstream.send(msg["bytes"])
            elif msg.get("text") is not None:
                await upstream.send(msg["text"])

    async def to_client():
        async for msg in upstream:
            if isinstance(msg, bytes):
                await client.send_bytes(msg)
            else:
                await client.send_text(msg)

    tasks = [asyncio.create_task(to_upstream()), asyncio.create_task(to_client())]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
        for t in done:
            if t.exception() and not isinstance(t.exception(), (WebSocketDisconnect,
                                                                  websockets.ConnectionClosed)):
                log.warning("live: relay ended with %r", t.exception())
    finally:
        await upstream.close()
        try:
            await client.close(code=upstream.close_code or 1000)
        except Exception:
            pass   # already closed by the browser
