"""AI providers, the models picked from each, default models, and the AI fix.

A provider is an endpoint with a kind:
- openai: any OpenAI-compatible API (OpenAI, Groq, OpenRouter, LM Studio, vLLM...). base_url
  includes the version, e.g. https://api.openai.com/v1. Text models chat; speech models go
  through /audio/transcriptions.
- ollama: base_url like http://hstudio25.local:11434. Text models only.
- anthropic: base_url https://api.anthropic.com. Text models only.
- indic-speak: the Mac Studio speech server (base_url as ASR_WORKER_URL). Speech models, and
  the only kind that streams live text.

Models are named by reference "<provider id>:<model id>" (a UUID has no colon, so the first
colon splits it). API keys are stored encrypted with MASTER_KEY and never sent to clients.
"""
from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import asr_client, crypto
from .config import settings
from .db import pool

log = logging.getLogger("ai")
router = APIRouter(prefix="/ai", tags=["AI"])

Kind = Literal["openai", "ollama", "anthropic", "indic-speak"]
ModelKind = Literal["text", "speech"]
DEFAULT_URLS = {"anthropic": "https://api.anthropic.com", "openai": "https://api.openai.com/v1"}
SETTINGS_KEY = "models"
USES = ("fix", "record", "live")


class ModelPick(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    kind: ModelKind = "text"


class ProviderIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: Kind
    base_url: str | None = Field(None, max_length=500)
    api_key: str | None = Field(None, max_length=500)
    models: list[ModelPick] = []
    enabled: bool = True


class ProviderPatch(BaseModel):
    """Leave a field out to keep it. api_key "" removes the key."""
    name: str | None = Field(None, min_length=1, max_length=80)
    base_url: str | None = Field(None, max_length=500)
    api_key: str | None = Field(None, max_length=500)
    models: list[ModelPick] | None = None
    enabled: bool | None = None


class DefaultModels(BaseModel):
    fix: str | None = None
    record: str | None = None
    live: str | None = None


class FixIn(BaseModel):
    text: str = Field(min_length=1, max_length=50_000)
    model: str | None = None          # a model reference; the default fix model when left out
    instruction: str | None = Field(None, max_length=2000)
    language: str | None = Field(None, max_length=20)


@dataclass
class Provider:
    id: str
    name: str
    kind: str
    base_url: str
    api_key: str | None


# -- storage ---------------------------------------------------------------------------------------

def _public(row: dict) -> dict:
    return {"id": row["id"], "name": row["name"], "kind": row["kind"], "base_url": row["base_url"],
            "has_key": row["api_key"] is not None, "models": row["models"], "enabled": row["enabled"]}


def _clean_url(kind: str, url: str | None) -> str:
    url = (url or DEFAULT_URLS.get(kind) or "").strip().rstrip("/")
    if not re.match(r"^https?://[^\s/]+", url):
        raise HTTPException(400, "base_url must be an http(s) address")
    return url


def _picks(models: list[ModelPick], kind: str) -> list[dict]:
    seen, out = set(), []
    for m in models:
        mk = "speech" if kind == "indic-speak" else ("text" if kind in ("ollama", "anthropic") else m.kind)
        if (m.id, mk) not in seen:
            seen.add((m.id, mk))
            out.append({"id": m.id.strip(), "kind": mk})
    return out


def load_provider(conn, provider_id: str) -> Provider | None:
    row = conn.execute("SELECT * FROM ai_providers WHERE id = %s", (provider_id,)).fetchone()
    if not row:
        return None
    key = crypto.decrypt_secret(bytes(row["api_key"]), f"provider:{row['id']}") if row["api_key"] else None
    return Provider(str(row["id"]), row["name"], row["kind"], row["base_url"], key)


def split_ref(ref: str) -> tuple[str, str]:
    pid, _, model = (ref or "").partition(":")
    try:
        UUID(pid)
    except ValueError:
        raise HTTPException(400, "model must be '<provider id>:<model>'")
    if not model:
        raise HTTPException(400, "model must be '<provider id>:<model>'")
    return pid, model


def defaults(conn) -> dict:
    row = conn.execute("SELECT value FROM app_settings WHERE key = %s", (SETTINGS_KEY,)).fetchone()
    value = (row or {}).get("value") or {}
    return {u: value.get(u) for u in USES}


def resolve(conn, ref: str | None, use: str) -> tuple[Provider, str] | None:
    """The provider and model for `ref`, or the default for `use` (fix, record, live) when ref is
    empty. None when nothing is set up."""
    ref = ref or defaults(conn).get(use)
    if not ref:
        return None
    pid, model = split_ref(ref)
    p = load_provider(conn, pid)
    if p is None:
        raise HTTPException(404, "that model's provider no longer exists")
    return p, model


def seed_from_env(conn) -> None:
    """On the first start, make providers from ASR_WORKER_URL and OLLAMA_URL so the app works as
    before; afterwards the settings are the user's (deleting a provider keeps it deleted)."""
    if conn.execute("SELECT 1 FROM app_settings WHERE key = 'ai_seeded'").fetchone():
        return
    chosen = {}
    if settings.asr_worker_url:
        row = conn.execute(
            """INSERT INTO ai_providers (name, kind, base_url, models) VALUES ('indic-speak (Mac Studio)', 'indic-speak',
               %s, '[{"id": "auto", "kind": "speech"}]') RETURNING id""", (settings.asr_worker_url.rstrip("/"),)).fetchone()
        chosen["record"] = chosen["live"] = f"{row['id']}:auto"
    if settings.ollama_url:
        conn.execute("INSERT INTO ai_providers (name, kind, base_url) VALUES ('Ollama', 'ollama', %s)",
                     (settings.ollama_url.rstrip("/"),))
    conn.execute("INSERT INTO app_settings (key, value) VALUES (%s, %s) ON CONFLICT (key) DO NOTHING",
                 (SETTINGS_KEY, json.dumps({**{u: None for u in USES}, **chosen})))
    conn.execute("INSERT INTO app_settings (key, value) VALUES ('ai_seeded', 'true') ON CONFLICT DO NOTHING")


# -- calling providers ---------------------------------------------------------------------------

def _headers(p: Provider) -> dict:
    if p.kind == "anthropic":
        return {"x-api-key": p.api_key or "", "anthropic-version": "2023-06-01"}
    return {"authorization": f"Bearer {p.api_key}"} if p.api_key else {}


def _err(p: Provider, e: Exception) -> HTTPException:
    if isinstance(e, httpx.HTTPStatusError):
        detail = e.response.text[:300]
        return HTTPException(502, f"{p.name} answered {e.response.status_code}: {detail}")
    return HTTPException(502, f"{p.name} is not reachable: {e}")


def available_models(p: Provider, client: httpx.Client | None = None) -> list[dict]:
    """What the provider offers, each with a guess at whether it is a text or speech model."""
    http = client or httpx.Client(timeout=20)
    try:
        if p.kind == "ollama":
            r = http.get(f"{p.base_url}/api/tags", headers=_headers(p))
            r.raise_for_status()
            return [{"id": m["name"], "kind": "text"} for m in r.json().get("models", [])]
        if p.kind == "indic-speak":
            r = http.get(f"{p.base_url}/v1/models", params={"modality": "asr"})
            r.raise_for_status()
            ids = [m["id"] for m in r.json().get("data", [])]
            return [{"id": "auto", "kind": "speech"}] + [{"id": i, "kind": "speech"} for i in ids if i != "auto"]
        url = f"{p.base_url}/v1/models" if p.kind == "anthropic" else f"{p.base_url}/models"
        r = http.get(url, headers=_headers(p))
        r.raise_for_status()
        out = []
        for m in r.json().get("data", []):
            mid = m.get("id", "")
            speech = p.kind == "openai" and re.search(r"whisper|transcribe|stt|speech-to-text", mid, re.I)
            out.append({"id": mid, "kind": "speech" if speech else "text"})
        return sorted(out, key=lambda m: m["id"])
    except httpx.HTTPError as e:
        raise _err(p, e)
    finally:
        if client is None:
            http.close()


FIX_SYSTEM = """You clean up text that a person dictated or typed into their notes app.
By default: fix speech-to-text mistakes, spelling, grammar slips, punctuation, capitalisation and \
spacing, and write numbers, dates and times the usual way. Keep the meaning, the voice and the \
language exactly as given. Never translate: Telugu stays in Telugu script, English stays English, \
and mixed Telugu-English stays mixed. Don't add, remove, summarise or answer anything.
When the user gives an instruction, it comes first: follow it (for example "make it a checklist" \
or "make it formal") and apply the rules above only where it doesn't say otherwise.
Reply with the finished text only. No preamble such as "Here is the text:", no quotes, labels, \
notes or explanations."""

# Openers small models add despite being told not to ("Here is the cleaned-up text:").
_PREAMBLE = re.compile(r"^\s*(here(?:'s| is| are)\b[^\n]{0,80}:|sure[,!.][^\n]{0,80}:?|certainly[,!.][^\n]{0,80}:?)\s*\n+",
                       re.I)


def _strip(text: str) -> str:
    """Drop a reasoning model's <think> block and a chatty opening line."""
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
    return _PREAMBLE.sub("", text, count=1).strip()


def chat(p: Provider, model: str, system: str, user: str, client: httpx.Client | None = None,
         timeout: float = 180) -> str:
    http = client or httpx.Client(timeout=timeout)
    try:
        if p.kind == "ollama":
            r = http.post(f"{p.base_url}/api/chat", headers=_headers(p), json={
                "model": model, "stream": False, "options": {"temperature": 0.2},
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]})
            r.raise_for_status()
            return _strip(r.json()["message"]["content"])
        if p.kind == "anthropic":
            r = http.post(f"{p.base_url}/v1/messages", headers=_headers(p), json={
                "model": model, "max_tokens": 8000, "system": system,
                "messages": [{"role": "user", "content": user}]})
            r.raise_for_status()
            return _strip("".join(b.get("text", "") for b in r.json().get("content", []) if b.get("type") == "text"))
        if p.kind == "openai":
            r = http.post(f"{p.base_url}/chat/completions", headers=_headers(p), json={
                "model": model, "temperature": 0.2,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]})
            r.raise_for_status()
            return _strip(r.json()["choices"][0]["message"]["content"] or "")
        raise HTTPException(400, f"{p.name} has no text models")
    except httpx.HTTPError as e:
        raise _err(p, e)
    except (KeyError, IndexError, TypeError, ValueError) as e:
        raise HTTPException(502, f"{p.name} sent an answer this app can't read: {e}")
    finally:
        if client is None:
            http.close()


def transcribe(p: Provider, model: str, audio: bytes, filename: str, language: str | None,
               timeout_s: float) -> asr_client.Transcript:
    """Speech to text with the chosen provider. Raises asr_client.AsrError (retryable or not)."""
    if p.kind == "indic-speak":
        return asr_client.transcribe(p.base_url, audio, filename=filename, language=language,
                                     timeout_s=timeout_s, model=model)
    if p.kind != "openai":
        raise asr_client.AsrError(f"{p.name} does no speech to text", retryable=False)
    data = {"model": model, "response_format": "json"}
    if language:
        data["language"] = language
    try:
        with httpx.Client(timeout=httpx.Timeout(timeout_s, connect=10)) as http:
            r = http.post(f"{p.base_url}/audio/transcriptions", headers=_headers(p),
                          files={"file": (filename, audio)}, data=data)
    except httpx.HTTPError as e:
        raise asr_client.AsrError(f"{p.name} is not reachable: {e}", retryable=True)
    if r.status_code >= 500 or r.status_code in (408, 429):
        raise asr_client.AsrError(f"{p.name} answered {r.status_code}", retryable=True)
    if r.status_code >= 400:
        raise asr_client.AsrError(f"{p.name} answered {r.status_code}: {r.text[:300]}", retryable=False)
    body = r.json()
    return asr_client.Transcript(text=(body.get("text") or "").strip(), language=body.get("language") or language,
                                 duration=float(body.get("duration") or 0), model=model, route=p.name)


# -- endpoints -----------------------------------------------------------------------------------

@router.get("/providers")
def list_providers() -> list[dict]:
    with pool.connection() as conn:
        return [_public(r) for r in conn.execute("SELECT * FROM ai_providers ORDER BY created_at").fetchall()]


@router.post("/providers", status_code=201)
def create_provider(body: ProviderIn) -> dict:
    url = _clean_url(body.kind, body.base_url)
    with pool.connection() as conn, conn.transaction():
        row = conn.execute(
            "INSERT INTO ai_providers (name, kind, base_url, models, enabled) VALUES (%s, %s, %s, %s, %s) RETURNING *",
            (body.name.strip(), body.kind, url, json.dumps(_picks(body.models, body.kind)), body.enabled)).fetchone()
        if body.api_key:
            row = conn.execute("UPDATE ai_providers SET api_key = %s WHERE id = %s RETURNING *",
                               (crypto.encrypt_secret(body.api_key.strip(), f"provider:{row['id']}"), row["id"])).fetchone()
    return _public(row)


@router.patch("/providers/{provider_id}")
def update_provider(provider_id: UUID, patch: ProviderPatch) -> dict:
    fields = patch.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "nothing to change")
    with pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT * FROM ai_providers WHERE id = %s FOR UPDATE", (provider_id,)).fetchone()
        if not row:
            raise HTTPException(404, "provider not found")
        sets, params = [], []
        if "name" in fields:
            sets.append("name = %s"); params.append(fields["name"].strip())
        if "base_url" in fields:
            sets.append("base_url = %s"); params.append(_clean_url(row["kind"], fields["base_url"]))
        if "api_key" in fields:
            key = (fields["api_key"] or "").strip()
            sets.append("api_key = %s")
            params.append(crypto.encrypt_secret(key, f"provider:{provider_id}") if key else None)
        if "models" in fields:
            sets.append("models = %s"); params.append(json.dumps(_picks(patch.models or [], row["kind"])))
        if "enabled" in fields:
            sets.append("enabled = %s"); params.append(bool(fields["enabled"]))
        row = conn.execute(f"UPDATE ai_providers SET {', '.join(sets)}, updated_at = now() WHERE id = %s RETURNING *",
                           (*params, provider_id)).fetchone()
        _drop_missing_defaults(conn)
    return _public(row)


@router.delete("/providers/{provider_id}", status_code=204)
def delete_provider(provider_id: UUID) -> None:
    with pool.connection() as conn, conn.transaction():
        conn.execute("DELETE FROM ai_providers WHERE id = %s", (provider_id,))
        _drop_missing_defaults(conn)


@router.get("/providers/{provider_id}/available")
def provider_available(provider_id: UUID) -> list[dict]:
    """Ask the provider which models it has (also checks the address and key)."""
    with pool.connection() as conn:
        p = load_provider(conn, str(provider_id))
    if p is None:
        raise HTTPException(404, "provider not found")
    return available_models(p)


def _usable(conn) -> list[dict]:
    out = []
    for r in conn.execute("SELECT id, name, kind, models FROM ai_providers WHERE enabled ORDER BY created_at").fetchall():
        for m in r["models"]:
            out.append({"ref": f"{r['id']}:{m['id']}", "provider": r["name"], "provider_kind": r["kind"],
                        "model": m["id"], "kind": m["kind"], "live": r["kind"] == "indic-speak"})
    return out


def _drop_missing_defaults(conn) -> None:
    """Clear a default whose model was un-picked or whose provider went away."""
    refs = {m["ref"] for m in _usable(conn)}
    current = defaults(conn)
    fixed = {u: (v if v in refs else None) for u, v in current.items()}
    if fixed != current:
        _save_defaults(conn, fixed)


def _save_defaults(conn, value: dict) -> None:
    conn.execute(
        """INSERT INTO app_settings (key, value, updated_at) VALUES (%s, %s, now())
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()""",
        (SETTINGS_KEY, json.dumps(value)))


@router.get("/models")
def usable_models() -> dict:
    """Every picked model of every enabled provider, for the app's model menus, and the defaults."""
    with pool.connection() as conn:
        return {"models": _usable(conn), "defaults": defaults(conn)}


@router.put("/defaults")
def set_defaults(body: DefaultModels) -> dict:
    with pool.connection() as conn, conn.transaction():
        usable = {m["ref"]: m for m in _usable(conn)}
        for use, ref in body.model_dump().items():
            if ref is None:
                continue
            m = usable.get(ref)
            if m is None:
                raise HTTPException(400, f"{use}: pick one of the models set up in providers")
            if use == "fix" and m["kind"] != "text":
                raise HTTPException(400, "fix needs a text model")
            if use in ("record", "live") and m["kind"] != "speech":
                raise HTTPException(400, f"{use} needs a speech model")
            if use == "live" and not m["live"]:
                raise HTTPException(400, "live text needs an indic-speak model")
        _save_defaults(conn, body.model_dump())
        return defaults(conn)


@router.post("/fix")
def fix_text(body: FixIn) -> dict:
    """Run text through a text model to fix speech-to-text mistakes and tidy it up, optionally
    steered by an instruction. Nothing is saved: the client decides what to keep."""
    with pool.connection() as conn:
        found = resolve(conn, body.model, "fix")
    if not found:
        raise HTTPException(400, "pick a text model for AI fix in Settings first")
    p, model = found
    parts = []
    if body.instruction and body.instruction.strip():
        parts.append(f"Instruction (follow this): {body.instruction.strip()}")
    if body.language:
        parts.append(f"Spoken language hint: {body.language}")
    parts.append(f"Text:\n<<<\n{body.text}\n>>>")
    text = chat(p, model, FIX_SYSTEM, "\n\n".join(parts))
    if not text:
        raise HTTPException(502, f"{p.name} sent back no text")
    return {"text": text, "model": f"{p.id}:{model}"}
