"""Client for the indic-speak speech-to-text server on the Mac Studio (ASR_WORKER_URL).

Audio is submitted as a job (POST /v1/audio/transcriptions/jobs) and polled until it
finishes, so long recordings never hold one HTTP request open. indic-speak picks the
model (model=auto): Whisper for audio that is clearly English, the Indic model for
everything else, code-mixed Telugu/English included. The job is deleted once read so
the transcript does not linger on the Mac (it matters for secured spaces).
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Callable, Optional

import httpx

JOBS_PATH = "/v1/audio/transcriptions/jobs"


class AsrError(Exception):
    """`retryable` says whether trying again later may succeed (server down, busy, 5xx)."""

    def __init__(self, message: str, retryable: bool):
        super().__init__(message)
        self.retryable = retryable


@dataclass
class Transcript:
    text: str
    language: Optional[str]
    duration: float
    model: Optional[str]
    route: Optional[str]
    segments: list = field(default_factory=list)   # [{"start", "end", "text"}, ...]


def transcribe(base_url: str, audio: bytes, filename: str = "audio", language: Optional[str] = None,
               timeout_s: float = 3600, poll_s: float = 2.0, client: Optional[httpx.Client] = None,
               sleep: Callable[[float], None] = time.sleep, model: str = "auto") -> Transcript:
    """Transcribe `audio` and wait for the result (up to `timeout_s`). Raises AsrError."""
    if not base_url:
        raise AsrError("ASR_WORKER_URL is not set", retryable=False)
    own = client is None
    http = client or httpx.Client(base_url=base_url.rstrip("/"), timeout=httpx.Timeout(60.0, connect=10.0))
    try:
        data = {"model": model or "auto"}
        if language:
            data["language"] = language
        job = _json(_call(http, "POST", JOBS_PATH, files={"file": (filename, audio)}, data=data))
        job_id = job["id"]
        try:
            deadline = time.monotonic() + timeout_s
            delay = poll_s
            while job["status"] in ("queued", "running"):
                if time.monotonic() > deadline:
                    raise AsrError(f"ASR job {job_id} still {job['status']} after {timeout_s:.0f} s", retryable=True)
                sleep(delay)
                delay = min(delay * 1.5, 15.0)
                resp = _call(http, "GET", f"{JOBS_PATH}/{job_id}")
                if resp.status_code == 404:     # indic-speak restarted and lost the job
                    raise AsrError(f"ASR job {job_id} was lost (server restarted?)", retryable=True)
                job = _json(resp)
            if job["status"] == "failed":
                err = job.get("error") or {}
                raise AsrError(f"ASR job failed: {err.get('message', 'unknown error')}",
                               retryable=bool(err.get("retryable", True)))
            r = job["result"]
            return Transcript(
                text=r.get("text", ""), language=r.get("language"), duration=float(r.get("duration") or 0),
                model=r.get("model"), route=r.get("route"),
                segments=[{"start": s["start"], "end": s["end"], "text": s["text"]} for s in r.get("segments", [])],
            )
        finally:
            try:
                http.delete(f"{JOBS_PATH}/{job_id}")
            except httpx.HTTPError:
                pass
    finally:
        if own:
            http.close()


def _call(http: httpx.Client, method: str, path: str, **kw) -> httpx.Response:
    try:
        resp = http.request(method, path, **kw)
    except httpx.HTTPError as e:       # Mac asleep, network down, timeout
        raise AsrError(f"ASR worker unreachable: {e}", retryable=True) from e
    if resp.status_code >= 400 and resp.status_code != 404:
        try:
            message = resp.json()["error"]["message"]
        except Exception:
            message = resp.text[:200]
        retryable = resp.status_code >= 500 or resp.status_code in (408, 409, 429)
        raise AsrError(f"ASR worker returned {resp.status_code}: {message}", retryable=retryable)
    return resp


def _json(resp: httpx.Response) -> dict:
    if resp.status_code == 404:
        raise AsrError("ASR worker has no jobs endpoint (is indic-speak up to date?)", retryable=False)
    return resp.json()
