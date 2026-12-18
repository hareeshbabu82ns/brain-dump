import base64
import os

os.environ.setdefault("DATABASE_URL", "postgresql://unused")
os.environ.setdefault("MASTER_KEY", base64.b64encode(os.urandom(32)).decode())

import pytest  # noqa: E402

SESSION = {"id": "s" * 64, "user_id": "u", "username": "me", "is_locked": False, "pin_hash": None}


@pytest.fixture(autouse=True)
def signed_in(request, monkeypatch):
    """API tests run as a signed-in device (no database here). Mark a test `real_auth` to keep
    the real sign-in check."""
    if request.node.get_closest_marker("real_auth"):
        return
    from app import main
    monkeypatch.setattr(main.auth, "authenticate", lambda req: dict(SESSION))
    monkeypatch.setattr(main, "_ws_signed_in", lambda ws: True)


def pytest_configure(config):
    config.addinivalue_line("markers", "real_auth: keep the real sign-in check")
