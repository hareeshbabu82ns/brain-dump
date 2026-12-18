import time

import pytest
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from app import auth, main


def test_password_hash_round_trip():
    h = auth.hash_secret("correct horse battery")
    assert h.startswith("scrypt$") and "correct" not in h
    assert auth.verify_secret("correct horse battery", h)
    assert not auth.verify_secret("wrong", h)
    assert not auth.verify_secret("x", None) and not auth.verify_secret("x", "garbage")


def test_totp_matches_rfc6238_vector():
    # RFC 6238 test secret "12345678901234567890" at T=59 s gives 94287082 (8 digits) -> 287082.
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    assert auth.totp(secret, 59 // 30) == "287082"


def test_totp_window_and_replay():
    secret = auth.new_totp_secret()
    now = 1_800_000_000.0
    step = int(now // 30)
    code = auth.totp(secret, step)
    assert auth.check_totp(secret, code, 0, now=now) == step
    assert auth.check_totp(secret, f"{code[:3]} {code[3:]}", 0, now=now) == step   # spaces are fine
    assert auth.check_totp(secret, auth.totp(secret, step - 1), 0, now=now) == step - 1  # clock drift
    assert auth.check_totp(secret, auth.totp(secret, step - 2), 0, now=now) is None
    assert auth.check_totp(secret, code, step, now=now) is None    # already used: no replay
    assert auth.check_totp(secret, "12345", 0, now=now) is None


def test_signed_tokens():
    t = auth.make_token("mfa", {"u": "x"})
    assert auth.read_token("mfa", t)["u"] == "x"
    assert auth.read_token("other", t) is None                      # bound to its purpose
    body, sig = t.split(".")
    assert auth.read_token("mfa", body + "." + sig[::-1]) is None
    assert auth.read_token("mfa", auth.make_token("mfa", {"u": "x"}, ttl=-1)) is None


def test_recovery_codes_normalise():
    codes = auth.new_recovery_codes()
    assert len(set(codes)) == 10 and all(len(c) == 9 and c[4] == "-" for c in codes)
    assert auth._norm_recovery(codes[0].upper().replace("-", " ")) == codes[0]


def test_qr_svg():
    svg = auth.qr_svg(auth.otpauth_uri("ABC", "me"))
    assert svg.startswith("<svg") and "</svg>" in svg


def test_device_names():
    assert auth._device_name("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1") == "iPhone · Safari"
    assert auth._device_name("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130 Safari/537.36") == "Mac · Chrome"


@pytest.mark.real_auth
def test_middleware_blocks_without_session(monkeypatch):
    calls = []

    def fake(req):
        calls.append(req.url.path)
        return auth._unauthorized("login_required", "Sign in")
    monkeypatch.setattr(main.auth, "authenticate", fake)
    client = TestClient(main.app)
    res = client.get("/spaces")
    assert res.status_code == 401 and res.json()["detail"]["code"] == "login_required"
    assert client.get("/health").status_code == 200          # public
    assert calls == ["/spaces"]


@pytest.mark.real_auth
def test_middleware_reports_locked(monkeypatch):
    monkeypatch.setattr(main.auth, "authenticate", lambda req: auth._unauthorized("locked", "PIN"))
    res = TestClient(main.app).get("/items")
    assert res.status_code == 401 and res.json()["detail"]["code"] == "locked"


@pytest.mark.real_auth
def test_live_refuses_signed_out(monkeypatch):
    monkeypatch.setattr(main.auth, "authenticate_ws", lambda token: None)
    with TestClient(main.app).websocket_connect("/live") as ws:
        assert ws.receive_json()["code"] == "unauthorized"


def test_setup_code_guesses_rotate(monkeypatch):
    auth._new_setup_code()
    first = auth._setup["code"]
    for _ in range(10):
        with pytest.raises(Exception):
            auth._check_setup_code("WRONG")
    assert auth._setup["code"] != first
    auth._check_setup_code(auth._setup["code"].lower())   # case doesn't matter
