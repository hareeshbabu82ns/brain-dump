"""Background jobs (Procrastinate on Postgres). Filled in during milestone 4.

Routing plan:
- Mac Studio (native, ASR_WORKER_URL / OLLAMA_URL): Indic speech to text, MLX Whisper,
  larger Ollama models for tags and summaries.
- kasm (NVIDIA containers, optional): IndicConformer, Whisper int8, bge-m3 embeddings.
Jobs wait in the queue while a worker is off.
"""
import procrastinate

from .config import settings

queue = procrastinate.App(connector=procrastinate.PsycopgConnector(conninfo=settings.database_url))


@queue.task(name="transcribe", queue="speech", retry=5)
def transcribe(item_id: str) -> None:
    raise NotImplementedError("milestone 4")


@queue.task(name="archive_link", queue="web", retry=3)
def archive_link(item_id: str) -> None:
    raise NotImplementedError("milestone 4")


@queue.task(name="ocr", queue="ocr", retry=3)
def ocr(item_id: str) -> None:
    raise NotImplementedError("milestone 4: reuse hocr / Docling")
