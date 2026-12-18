import base64
import json
import os

os.environ.setdefault("DATABASE_URL", "postgresql://unused")
os.environ["MASTER_KEY"] = base64.b64encode(os.urandom(32)).decode()

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from app import ai, crypto  # noqa: E402


def mock(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


def prov(kind, url="http://p", key="sk-1"):
    return ai.Provider("00000000-0000-0000-0000-000000000001", f"P-{kind}", kind, url, key)


def test_chat_openai_sends_system_and_strips_think():
    seen = {}

    def h(req):
        seen["url"], seen["auth"], seen["body"] = str(req.url), req.headers.get("authorization"), json.loads(req.content)
        return httpx.Response(200, json={"choices": [{"message": {"content": "<think>hmm</think>\nFixed text."}}]})
    out = ai.chat(prov("openai", "http://p/v1"), "gpt-x", "SYS", "USER", client=mock(h))
    assert out == "Fixed text."
    assert seen["url"] == "http://p/v1/chat/completions" and seen["auth"] == "Bearer sk-1"
    assert seen["body"]["messages"][0] == {"role": "system", "content": "SYS"}


def test_chat_ollama_and_anthropic():
    def h(req):
        if req.url.path == "/api/chat":
            return httpx.Response(200, json={"message": {"content": "olla"}})
        assert req.headers["x-api-key"] == "sk-1" and req.url.path == "/v1/messages"
        assert json.loads(req.content)["system"] == "S"
        return httpx.Response(200, json={"content": [{"type": "text", "text": "claude"}]})
    assert ai.chat(prov("ollama", key=None), "m", "S", "U", client=mock(h)) == "olla"
    assert ai.chat(prov("anthropic"), "m", "S", "U", client=mock(h)) == "claude"


def test_chat_reports_provider_errors():
    with pytest.raises(HTTPException) as e:
        ai.chat(prov("openai"), "m", "S", "U", client=mock(lambda r: httpx.Response(401, text="bad key")))
    assert e.value.status_code == 502 and "401" in e.value.detail


def test_available_models_per_kind():
    def h(req):
        if req.url.path == "/models":
            return httpx.Response(200, json={"data": [{"id": "whisper-large-v3"}, {"id": "llama-3.3"}]})
        if req.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "qwen3:8b"}]})
        if req.url.path == "/v1/models":
            assert req.url.params.get("modality") == "asr"
            return httpx.Response(200, json={"data": [{"id": "indic-transcribe"}, {"id": "auto"}]})
    assert ai.available_models(prov("openai"), client=mock(h)) == [
        {"id": "llama-3.3", "kind": "text"}, {"id": "whisper-large-v3", "kind": "speech"}]
    assert ai.available_models(prov("ollama"), client=mock(h)) == [{"id": "qwen3:8b", "kind": "text"}]
    assert ai.available_models(prov("indic-speak"), client=mock(h)) == [
        {"id": "auto", "kind": "speech"}, {"id": "indic-transcribe", "kind": "speech"}]


def test_picks_force_kind_by_provider():
    picks = [ai.ModelPick(id="a", kind="speech"), ai.ModelPick(id="a", kind="speech"), ai.ModelPick(id="b")]
    assert ai._picks(picks, "ollama") == [{"id": "a", "kind": "text"}, {"id": "b", "kind": "text"}]
    assert ai._picks(picks, "indic-speak") == [{"id": "a", "kind": "speech"}, {"id": "b", "kind": "speech"}]


def test_split_ref():
    pid = "00000000-0000-0000-0000-000000000001"
    assert ai.split_ref(f"{pid}:qwen3:8b") == (pid, "qwen3:8b")
    for bad in ["", "nope:model", f"{pid}:"]:
        with pytest.raises(HTTPException):
            ai.split_ref(bad)


def test_secret_round_trip_is_bound_to_its_row():
    blob = crypto.encrypt_secret("sk-123", "provider:a")
    assert crypto.decrypt_secret(blob, "provider:a") == "sk-123"
    with pytest.raises(Exception):
        crypto.decrypt_secret(blob, "provider:b")


def test_openai_transcription(monkeypatch):
    sent = {}

    class FakeClient(httpx.Client):
        def __init__(self, **kw):
            super().__init__(transport=httpx.MockTransport(self.h))

        def h(self, req):
            sent["url"] = str(req.url)
            sent["body"] = req.content
            return httpx.Response(200, json={"text": " hello there ", "language": "en", "duration": 2})
    monkeypatch.setattr(ai.httpx, "Client", FakeClient)
    t = ai.transcribe(prov("openai", "http://p/v1"), "whisper-1", b"audio", "a.webm", "en", 60)
    assert t.text == "hello there" and t.language == "en" and sent["url"] == "http://p/v1/audio/transcriptions"
    assert b'name="model"' in sent["body"] and b"whisper-1" in sent["body"]


def test_strip_drops_chatty_openers_only():
    assert ai._strip("Here is the cleaned-up text:\n\nBuy milk.") == "Buy milk."
    assert ai._strip("Sure! Here you go:\nBuy milk.") == "Buy milk."
    assert ai._strip("Here is my plan for Monday.") == "Here is my plan for Monday."
