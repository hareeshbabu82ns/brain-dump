import json

import httpx
import pytest

from app.asr_client import AsrError, transcribe

DONE = {"text": "నమస్కారం", "language": "te", "duration": 2.5, "model": "indic-transcribe", "route": "detected:te",
        "segments": [{"id": 0, "start": 0.0, "end": 2.5, "text": "నమస్కారం"}]}


def fake_server(statuses, final=None, error=None, submit_status=202):
    """indic-speak jobs API: each GET returns the next status in `statuses`."""
    calls = {"posts": [], "gets": 0, "deletes": 0}
    seq = list(statuses)

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "POST":
            calls["posts"].append(req.content)
            if submit_status != 202:
                return httpx.Response(submit_status, json={"error": {"message": "nope"}})
            return httpx.Response(202, json={"id": "asrjob_1", "status": "queued"})
        if req.method == "DELETE":
            calls["deletes"] += 1
            return httpx.Response(200, json={"deleted": True})
        calls["gets"] += 1
        status = seq.pop(0) if seq else "completed"
        if status == "gone":
            return httpx.Response(404, json={"error": {"message": "not found"}})
        body = {"id": "asrjob_1", "status": status, "result": None, "error": None}
        if status == "completed":
            body["result"] = final or DONE
        if status == "failed":
            body["error"] = error
        return httpx.Response(200, json=body)

    client = httpx.Client(base_url="http://asr", transport=httpx.MockTransport(handler))
    return client, calls


def run(client, **kw):
    return transcribe("http://asr", b"RIFF....", filename="a.m4a", client=client, sleep=lambda s: None, **kw)


def test_polls_until_done_and_deletes_job():
    client, calls = fake_server(["running", "running", "completed"])
    t = run(client, language="te")
    assert (t.text, t.language, t.model, t.route) == ("నమస్కారం", "te", "indic-transcribe", "detected:te")
    assert t.segments == [{"start": 0.0, "end": 2.5, "text": "నమస్కారం"}]
    assert calls["gets"] == 3 and calls["deletes"] == 1
    assert b'name="model"\r\n\r\nauto' in calls["posts"][0] and b'name="language"\r\n\r\nte' in calls["posts"][0]


def test_no_language_hint_is_not_sent():
    client, calls = fake_server(["completed"])
    run(client)
    assert b'name="language"' not in calls["posts"][0]


def test_bad_audio_is_not_retryable():
    client, calls = fake_server(["failed"], error={"message": "corrupt", "retryable": False})
    with pytest.raises(AsrError) as e:
        run(client)
    assert not e.value.retryable and calls["deletes"] == 1


def test_lost_job_and_busy_server_are_retryable():
    client, _ = fake_server(["gone"])
    with pytest.raises(AsrError) as e:
        run(client)
    assert e.value.retryable
    client, _ = fake_server([], submit_status=503)
    with pytest.raises(AsrError) as e:
        run(client)
    assert e.value.retryable


def test_unreachable_is_retryable():
    def down(req):
        raise httpx.ConnectError("no route to host")
    client = httpx.Client(base_url="http://asr", transport=httpx.MockTransport(down))
    with pytest.raises(AsrError) as e:
        run(client)
    assert e.value.retryable


def test_timeout_is_retryable():
    client, _ = fake_server(["running"] * 1000)
    with pytest.raises(AsrError) as e:
        run(client, timeout_s=-1)
    assert e.value.retryable
