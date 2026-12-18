import base64
import os

os.environ.setdefault("DATABASE_URL", "postgresql://unused")
os.environ["MASTER_KEY"] = base64.b64encode(os.urandom(32)).decode()

from app import crypto  # noqa: E402


def test_round_trip():
    wrapped = crypto.new_wrapped_space_key("space-1")
    key = crypto.unwrap_space_key("space-1", wrapped)
    token = crypto.encrypt_text(key, "secret note", "item-1")
    assert token != "secret note"
    assert crypto.decrypt_text(key, token, "item-1") == "secret note"


def test_wrong_item_fails():
    key = crypto.unwrap_space_key("s", crypto.new_wrapped_space_key("s"))
    token = crypto.encrypt_text(key, "x", "item-1")
    try:
        crypto.decrypt_text(key, token, "item-2")
    except Exception:
        return
    raise AssertionError("decrypt with the wrong item id should fail")


def test_file_roundtrip_is_bound_to_item_and_purpose():
    import pytest
    from cryptography.exceptions import InvalidTag
    key = os.urandom(32)
    blob = crypto.encrypt_bytes(key, b"\x00audio\xff", "item-1", "audio")
    assert crypto.decrypt_bytes(key, blob, "item-1", "audio") == b"\x00audio\xff"
    for item, purpose in (("item-2", "audio"), ("item-1", "image")):
        with pytest.raises(InvalidTag):
            crypto.decrypt_bytes(key, blob, item, purpose)
