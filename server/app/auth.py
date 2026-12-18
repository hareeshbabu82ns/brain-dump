"""Sign-in: one owner account with a password and an authenticator app (TOTP), sessions per
device, and an optional per-device PIN that unlocks a session after it locks when idle.

- First run: while no account exists, the API logs a one-time setup code. Creating the account
  needs it, so whoever reaches the site first can't claim it.
- Sign in: password, then a 6-digit code from the authenticator app (or a recovery code). Five
  wrong tries in a row block sign-in for 15 minutes.
- Sessions: a random token in an HttpOnly cookie (or `Authorization: Bearer` for native apps);
  the database keeps only its SHA-256. A session lasts 30 days from its last use.
- PIN: a device with a PIN locks after `lock_after_minutes` without use while on screen (the
  client marks those requests with `x-bd-active: 1`), or at once with POST /auth/lock. While
  locked, every route but /auth/* answers 401 {"code": "locked"}. Five wrong PINs sign the
  device out.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import struct
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import crypto
from .config import settings
from .db import pool

log = logging.getLogger("auth")
router = APIRouter(prefix="/auth", tags=["Auth"])

COOKIE = "bd_session"
SESSION_DAYS = 30
MAX_FAILURES = 5
BLOCK_MINUTES = 15
PIN_TRIES = 5
ISSUER = "Brain dump"

# Routes anyone may call (the rest need a signed-in, unlocked session).
PUBLIC = {"/health", "/auth/status", "/auth/setup/start", "/auth/setup/confirm", "/auth/login", "/auth/mfa",
          "/auth/logout", "/auth/unlock"}


# -- hashing ---------------------------------------------------------------------------------------

_SCRYPT = {"n": 2 ** 15, "r": 8, "p": 1}


def hash_secret(secret: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(secret.encode(), salt=salt, maxmem=64 * 1024 * 1024, dklen=32, **_SCRYPT)
    return f"scrypt${_SCRYPT['n']}${_SCRYPT['r']}${_SCRYPT['p']}${base64.b64encode(salt).decode()}${base64.b64encode(digest).decode()}"


def verify_secret(secret: str, stored: str | None) -> bool:
    if not stored:
        return False
    try:
        _, n, r, p, salt, digest = stored.split("$")
        got = hashlib.scrypt(secret.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                             maxmem=64 * 1024 * 1024, dklen=32)
        return hmac.compare_digest(got, base64.b64decode(digest))
    except (ValueError, TypeError):
        return False


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


# -- TOTP (RFC 6238: SHA-1, 6 digits, 30 s) --------------------------------------------------------

def new_totp_secret() -> str:
    return base64.b32encode(os.urandom(20)).decode().rstrip("=")


def totp(secret: str, step: int) -> str:
    key = base64.b32decode(secret + "=" * (-len(secret) % 8))
    mac = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    off = mac[-1] & 0x0F
    return f"{(struct.unpack('>I', mac[off:off + 4])[0] & 0x7FFFFFFF) % 1_000_000:06d}"


def check_totp(secret: str, code: str, last_step: int, now: float | None = None) -> int | None:
    """The step the code belongs to (one step either side, for clock drift), or None. A step at or
    before `last_step` was already used, so a code can't be replayed."""
    code = re.sub(r"\s", "", code or "")
    if not re.fullmatch(r"\d{6}", code):
        return None
    current = int((now or time.time()) // 30)
    for step in (current - 1, current, current + 1):
        if step > last_step and hmac.compare_digest(totp(secret, step), code):
            return step
    return None


def otpauth_uri(secret: str, username: str) -> str:
    return (f"otpauth://totp/{quote(ISSUER)}:{quote(username)}?secret={secret}&issuer={quote(ISSUER)}"
            "&algorithm=SHA1&digits=6&period=30")


def qr_svg(data: str) -> str:
    import segno
    import io
    buf = io.BytesIO()
    segno.make(data, error="m").save(buf, kind="svg", scale=5, border=2, dark="#111", light="#fff", xmldecl=False,
                                     svgns=True, nl=False)
    return buf.getvalue().decode()


# -- recovery codes ------------------------------------------------------------------------------

_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"   # no 0/o, 1/l/i


def new_recovery_codes(n: int = 10) -> list[str]:
    return ["-".join("".join(secrets.choice(_ALPHABET) for _ in range(4)) for _ in range(2)) for _ in range(n)]


def _norm_recovery(code: str) -> str:
    c = re.sub(r"[\s-]", "", code or "").lower()
    return f"{c[:4]}-{c[4:]}" if len(c) == 8 else c


# -- signed short-lived tokens (between password and code) -----------------------------------------

def _sign_key(purpose: str) -> bytes:
    return hashlib.sha256(base64.b64decode(settings.master_key) + purpose.encode()).digest()


def make_token(purpose: str, payload: dict, ttl: int = 300) -> str:
    body = base64.urlsafe_b64encode(json.dumps({**payload, "exp": int(time.time()) + ttl}).encode()).decode()
    sig = base64.urlsafe_b64encode(hmac.new(_sign_key(purpose), body.encode(), hashlib.sha256).digest()).decode()
    return f"{body}.{sig}"


def read_token(purpose: str, token: str) -> dict | None:
    try:
        body, sig = token.split(".")
        want = base64.urlsafe_b64encode(hmac.new(_sign_key(purpose), body.encode(), hashlib.sha256).digest()).decode()
        if not hmac.compare_digest(sig, want):
            return None
        data = json.loads(base64.urlsafe_b64decode(body))
        return data if data.get("exp", 0) > time.time() else None
    except (ValueError, TypeError):
        return None


# -- first-run setup code --------------------------------------------------------------------------

_setup = {"code": None, "tries": 0}


def setup_needed(conn) -> bool:
    return conn.execute("SELECT 1 FROM users WHERE totp_enabled").fetchone() is None


def announce_setup(conn) -> None:
    """At start: while there is no account, make a setup code and print it in the log."""
    if setup_needed(conn):
        _new_setup_code()


def _new_setup_code() -> None:
    _setup["code"] = "-".join("".join(secrets.choice("ABCDEFGHJKMNPQRSTUVWXYZ23456789") for _ in range(4)) for _ in range(3))
    _setup["tries"] = 0
    log.warning("\n\n  No account yet. Open the web app and create it with this setup code:  %s\n", _setup["code"])
    print(f"\n  Brain dump setup code (needed to create the account): {_setup['code']}\n", flush=True)


def _check_setup_code(code: str) -> None:
    if not _setup["code"]:
        raise HTTPException(409, "the account already exists")
    if not hmac.compare_digest((code or "").strip().upper(), _setup["code"]):
        _setup["tries"] += 1
        if _setup["tries"] >= 10:   # too many guesses: a new code goes to the log
            _new_setup_code()
        raise HTTPException(403, "wrong setup code: find it in the API's log")


# -- sessions ------------------------------------------------------------------------------------

def _device_name(ua: str) -> str:
    ua = ua or ""
    os_name = next((n for k, n in [("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Mac OS X", "Mac"),
                                   ("Windows", "Windows"), ("Linux", "Linux")] if k in ua), "Device")
    browser = next((n for k, n in [("Edg/", "Edge"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"), ("Safari/", "Safari")]
                    if k in ua), "")
    return f"{os_name} · {browser}" if browser else os_name


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    return (fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else ""))[:64]


def _secure(request: Request) -> bool:
    return request.headers.get("x-forwarded-proto", request.url.scheme) == "https"


def _set_cookie(response: Response, request: Request, token: str) -> None:
    response.set_cookie(COOKIE, token, max_age=SESSION_DAYS * 86400, httponly=True, secure=_secure(request),
                        samesite="lax", path="/")


def _create_session(conn, user_id, request: Request, response: Response) -> str:
    token = secrets.token_urlsafe(32)
    conn.execute(
        """INSERT INTO sessions (id, user_id, device, user_agent, ip, expires_at)
           VALUES (%s, %s, %s, %s, %s, now() + %s * interval '1 day')""",
        (_sha(token), user_id, _device_name(request.headers.get("user-agent", "")),
         request.headers.get("user-agent", "")[:300], _client_ip(request), SESSION_DAYS))
    _set_cookie(response, request, token)
    return token


def _token(request) -> str | None:
    auth = request.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return request.cookies.get(COOKIE)


def load_session(conn, token: str | None) -> dict | None:
    """The session for a token, with `is_locked` worked out, or None (missing, expired, revoked)."""
    if not token:
        return None
    s = conn.execute(
        """SELECT s.*, u.username, u.lock_after_minutes FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.id = %s AND s.revoked_at IS NULL AND s.expires_at > now() AND u.totp_enabled""",
        (_sha(token),)).fetchone()
    if not s:
        return None
    idle = datetime.now(timezone.utc) - s["last_active"]
    s["is_locked"] = bool(s["pin_hash"]) and (s["locked"] or idle > timedelta(minutes=s["lock_after_minutes"]))
    return s


def _touch(conn, s: dict, active: bool) -> None:
    conn.execute(
        f"""UPDATE sessions SET last_seen = now(), expires_at = now() + %s * interval '1 day'
                {', last_active = now()' if active else ''} WHERE id = %s""",
        (SESSION_DAYS, s["id"]))


def authenticate(request: Request) -> dict | JSONResponse:
    """For the middleware: the session of a signed-in, unlocked device, or the 401 to send."""
    with pool.connection() as conn:
        s = load_session(conn, _token(request))
        if s is None:
            return _unauthorized("login_required", "Sign in to continue")
        if s["is_locked"]:
            return _unauthorized("locked", "Enter your PIN to unlock")
        _touch(conn, s, request.headers.get("x-bd-active") == "1")
    return s


def authenticate_ws(token: str | None) -> dict | None:
    with pool.connection() as conn:
        s = load_session(conn, token)
        return s if s and not s["is_locked"] else None


def _unauthorized(code: str, message: str) -> JSONResponse:
    return JSONResponse({"detail": {"code": code, "message": message}}, status_code=401)


def _current(request: Request, conn, allow_locked: bool = False) -> dict:
    s = load_session(conn, _token(request))
    if s is None:
        raise HTTPException(401, {"code": "login_required", "message": "Sign in to continue"})
    if s["is_locked"] and not allow_locked:
        raise HTTPException(401, {"code": "locked", "message": "Enter your PIN to unlock"})
    return s


# -- bodies ----------------------------------------------------------------------------------------

class SetupStart(BaseModel):
    setup_code: str = Field(max_length=40)
    username: str = Field(min_length=1, max_length=60)
    password: str = Field(min_length=10, max_length=200)


class SetupConfirm(BaseModel):
    setup_code: str = Field(max_length=40)
    code: str = Field(max_length=20)


class Login(BaseModel):
    username: str = Field(max_length=60)
    password: str = Field(max_length=200)


class Mfa(BaseModel):
    mfa_token: str = Field(max_length=500)
    code: str = Field(max_length=20)


class PinIn(BaseModel):
    pin: str = Field(pattern=r"^\d{4,8}$")


class PasswordChange(BaseModel):
    current: str = Field(max_length=200)
    new: str = Field(min_length=10, max_length=200)


class CodeIn(BaseModel):
    code: str = Field(max_length=20)


class AuthSettings(BaseModel):
    lock_after_minutes: int = Field(ge=1, le=1440)


# -- endpoints ---------------------------------------------------------------------------------------

@router.get("/status")
def status(request: Request) -> dict:
    """What the app should show: account setup, sign in, the PIN lock, or the app itself."""
    with pool.connection() as conn:
        if setup_needed(conn):
            return {"setup_needed": True, "authenticated": False, "locked": False}
        s = load_session(conn, _token(request))
    if not s:
        return {"setup_needed": False, "authenticated": False, "locked": False}
    return {"setup_needed": False, "authenticated": True, "locked": s["is_locked"], "has_pin": bool(s["pin_hash"]),
            "username": s["username"], "lock_after_minutes": s["lock_after_minutes"], "device": s["device"],
            "pin_tries_left": PIN_TRIES - s["pin_failures"]}


@router.post("/setup/start")
def setup_start(body: SetupStart) -> dict:
    """Step 1 of creating the account: check the setup code, store the user (not yet usable), and
    hand back the authenticator secret as a QR code."""
    _check_setup_code(body.setup_code)
    username = body.username.strip()
    if not re.fullmatch(r"[\w.@+-]{1,60}", username):
        raise HTTPException(400, "use letters, digits and . _ @ + - in the username")
    secret = new_totp_secret()
    with pool.connection() as conn, conn.transaction():
        conn.execute("DELETE FROM users WHERE NOT totp_enabled")
        row = conn.execute("INSERT INTO users (username, password_hash, totp_secret) VALUES (%s, %s, %s) RETURNING id",
                           (username, hash_secret(body.password), b"pending")).fetchone()
        conn.execute("UPDATE users SET totp_secret = %s WHERE id = %s",
                     (crypto.encrypt_secret(secret, f"totp:{row['id']}"), row["id"]))
    uri = otpauth_uri(secret, username)
    return {"secret": secret, "otpauth_uri": uri, "qr_svg": qr_svg(uri)}


@router.post("/setup/confirm")
def setup_confirm(body: SetupConfirm, request: Request, response: Response) -> dict:
    """Step 2: the first code from the authenticator app proves it's set up. The account goes live,
    this device is signed in, and the recovery codes are shown once."""
    _check_setup_code(body.setup_code)
    with pool.connection() as conn, conn.transaction():
        user = conn.execute("SELECT * FROM users WHERE NOT totp_enabled ORDER BY created_at DESC LIMIT 1").fetchone()
        if not user:
            raise HTTPException(400, "start the setup again")
        secret = crypto.decrypt_secret(bytes(user["totp_secret"]), f"totp:{user['id']}")
        step = check_totp(secret, body.code, 0)
        if step is None:
            raise HTTPException(400, "that code doesn't match: check the time on your phone and try the next code")
        codes = new_recovery_codes()
        conn.execute("""UPDATE users SET totp_enabled = true, totp_last_step = %s, recovery_codes = %s, updated_at = now()
                         WHERE id = %s""", (step, [_sha(c) for c in codes], user["id"]))
        _create_session(conn, user["id"], request, response)
    _setup["code"] = None
    return {"recovery_codes": codes, "username": user["username"]}


def _blocked(user) -> None:
    if user["locked_until"] and user["locked_until"] > datetime.now(timezone.utc):
        mins = max(1, int((user["locked_until"] - datetime.now(timezone.utc)).total_seconds() // 60) + 1)
        raise HTTPException(429, f"too many wrong tries: wait {mins} minute{'s' if mins > 1 else ''}")


def _failed(conn, user) -> None:
    n = user["failed_logins"] + 1
    conn.execute(
        """UPDATE users SET failed_logins = %s,
                  locked_until = CASE WHEN %s >= %s THEN now() + %s * interval '1 minute' ELSE locked_until END
            WHERE id = %s""",
        (0 if n >= MAX_FAILURES else n, n, MAX_FAILURES, BLOCK_MINUTES, user["id"]))


_DUMMY_HASH = hash_secret("not-a-password")


@router.post("/login")
def login(body: Login) -> dict:
    """Step 1 of signing in: the password. Answers with a short-lived token for step 2 (the code)."""
    error = None
    with pool.connection() as conn, conn.transaction():
        user = conn.execute("SELECT * FROM users WHERE lower(username) = lower(%s) AND totp_enabled FOR UPDATE",
                            (body.username.strip(),)).fetchone()
        if not user:
            verify_secret(body.password, _DUMMY_HASH)   # same time as a real check
            error = HTTPException(401, "wrong username or password")
        else:
            _blocked(user)
            if not verify_secret(body.password, user["password_hash"]):
                _failed(conn, user)   # committed: the error is raised after the transaction
                error = HTTPException(401, "wrong username or password")
    if error:
        raise error
    return {"mfa_token": make_token("mfa", {"u": str(user["id"])})}


@router.post("/mfa")
def mfa(body: Mfa, request: Request, response: Response) -> dict:
    """Step 2: a code from the authenticator app, or a recovery code (each works once)."""
    data = read_token("mfa", body.mfa_token)
    if not data:
        raise HTTPException(401, "that took too long: sign in again")
    error = None
    with pool.connection() as conn, conn.transaction():
        user = conn.execute("SELECT * FROM users WHERE id = %s FOR UPDATE", (data["u"],)).fetchone()
        if not user:
            raise HTTPException(401, "sign in again")
        _blocked(user)
        secret = crypto.decrypt_secret(bytes(user["totp_secret"]), f"totp:{user['id']}")
        step = check_totp(secret, body.code, user["totp_last_step"])
        recovery = _sha(_norm_recovery(body.code))
        if step is not None:
            conn.execute("UPDATE users SET totp_last_step = %s, failed_logins = 0, locked_until = NULL WHERE id = %s",
                         (step, user["id"]))
        elif recovery in user["recovery_codes"]:
            conn.execute(
                """UPDATE users SET recovery_codes = array_remove(recovery_codes, %s), failed_logins = 0,
                          locked_until = NULL WHERE id = %s""", (recovery, user["id"]))
        else:
            _failed(conn, user)
            error = HTTPException(401, "that code doesn't match")
        if not error:
            _create_session(conn, user["id"], request, response)
    if error:
        raise error
    return {"ok": True, "recovery_codes_left": len(user["recovery_codes"]) - (1 if step is None else 0)}


@router.post("/logout")
def logout(request: Request, response: Response) -> dict:
    token = _token(request)
    if token:
        with pool.connection() as conn:
            conn.execute("UPDATE sessions SET revoked_at = now() WHERE id = %s", (_sha(token),))
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@router.post("/lock")
def lock(request: Request) -> dict:
    with pool.connection() as conn:
        s = _current(request, conn, allow_locked=True)
        if not s["pin_hash"]:
            raise HTTPException(400, "set a PIN on this device first")
        conn.execute("UPDATE sessions SET locked = true WHERE id = %s", (s["id"],))
    return {"locked": True}


@router.post("/unlock")
def unlock(body: PinIn, request: Request):
    with pool.connection() as conn:
        s = _current(request, conn, allow_locked=True)
        if not s["pin_hash"]:
            raise HTTPException(400, "this device has no PIN")
        if verify_secret(body.pin, s["pin_hash"]):
            conn.execute("UPDATE sessions SET pin_failures = 0, locked = false, last_active = now() WHERE id = %s", (s["id"],))
            return {"locked": False}
        failures = s["pin_failures"] + 1
        if failures >= PIN_TRIES:
            conn.execute("UPDATE sessions SET revoked_at = now() WHERE id = %s", (s["id"],))
        else:
            conn.execute("UPDATE sessions SET pin_failures = %s WHERE id = %s", (failures, s["id"]))
    # The failure is committed (the block above ended normally) before answering.
    if failures >= PIN_TRIES:
        res = JSONResponse({"detail": {"code": "login_required", "message": "Too many wrong PINs: sign in again"}},
                           status_code=401)
        res.delete_cookie(COOKIE, path="/")
        return res
    return JSONResponse({"detail": {"code": "wrong_pin", "message": "Wrong PIN", "tries_left": PIN_TRIES - failures}},
                        status_code=403)


@router.put("/pin")
def set_pin(body: PinIn, request: Request) -> dict:
    """Set or change this device's PIN (the device must be unlocked)."""
    with pool.connection() as conn:
        s = _current(request, conn)
        conn.execute("UPDATE sessions SET pin_hash = %s, pin_failures = 0, locked = false, last_active = now() WHERE id = %s",
                     (hash_secret(body.pin), s["id"]))
    return {"has_pin": True}


@router.delete("/pin")
def remove_pin(request: Request) -> dict:
    with pool.connection() as conn:
        s = _current(request, conn)
        conn.execute("UPDATE sessions SET pin_hash = NULL, pin_failures = 0, locked = false WHERE id = %s", (s["id"],))
    return {"has_pin": False}


@router.get("/sessions")
def list_sessions(request: Request) -> list[dict]:
    with pool.connection() as conn:
        s = _current(request, conn)
        rows = conn.execute(
            """SELECT id, device, ip, created_at, last_seen, pin_hash IS NOT NULL AS has_pin FROM sessions
                WHERE user_id = %s AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen DESC""",
            (s["user_id"],)).fetchall()
    return [{**r, "id": r["id"][:16], "current": r["id"] == s["id"]} for r in rows]


@router.delete("/sessions/{short_id}")
def revoke_session(short_id: str, request: Request) -> dict:
    """Sign a device out (by the id the session list shows)."""
    if not re.fullmatch(r"[0-9a-f]{16}", short_id):
        raise HTTPException(400, "bad session id")
    with pool.connection() as conn:
        s = _current(request, conn)
        n = conn.execute("UPDATE sessions SET revoked_at = now() WHERE user_id = %s AND left(id, 16) = %s AND revoked_at IS NULL",
                         (s["user_id"], short_id)).rowcount
    if not n:
        raise HTTPException(404, "no such device")
    return {"ok": True}


@router.post("/password")
def change_password(body: PasswordChange, request: Request) -> dict:
    """Change the password; every other device is signed out."""
    with pool.connection() as conn, conn.transaction():
        s = _current(request, conn)
        user = conn.execute("SELECT * FROM users WHERE id = %s FOR UPDATE", (s["user_id"],)).fetchone()
        if not verify_secret(body.current, user["password_hash"]):
            raise HTTPException(403, "the current password is wrong")
        conn.execute("UPDATE users SET password_hash = %s, updated_at = now() WHERE id = %s",
                     (hash_secret(body.new), user["id"]))
        conn.execute("UPDATE sessions SET revoked_at = now() WHERE user_id = %s AND id <> %s AND revoked_at IS NULL",
                     (user["id"], s["id"]))
    return {"ok": True}


@router.post("/recovery-codes")
def regenerate_recovery_codes(body: CodeIn, request: Request) -> dict:
    """New recovery codes (the old ones stop working); needs a current authenticator code."""
    with pool.connection() as conn, conn.transaction():
        s = _current(request, conn)
        user = conn.execute("SELECT * FROM users WHERE id = %s FOR UPDATE", (s["user_id"],)).fetchone()
        secret = crypto.decrypt_secret(bytes(user["totp_secret"]), f"totp:{user['id']}")
        step = check_totp(secret, body.code, user["totp_last_step"])
        if step is None:
            raise HTTPException(403, "that code doesn't match")
        codes = new_recovery_codes()
        conn.execute("UPDATE users SET recovery_codes = %s, totp_last_step = %s WHERE id = %s",
                     ([_sha(c) for c in codes], step, user["id"]))
    return {"recovery_codes": codes}


@router.patch("/settings")
def update_settings(body: AuthSettings, request: Request) -> dict:
    with pool.connection() as conn:
        s = _current(request, conn)
        conn.execute("UPDATE users SET lock_after_minutes = %s WHERE id = %s", (body.lock_after_minutes, s["user_id"]))
    return {"lock_after_minutes": body.lock_after_minutes}
