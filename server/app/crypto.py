"""Encryption at rest for secured spaces.

Each secured space has its own 256-bit data key. The data key is stored wrapped
(encrypted) by MASTER_KEY, which lives only in the server's secrets. Item text in a
secured space is stored as AES-256-GCM ciphertext; the server decrypts it in memory
to process it, then writes the results back encrypted.
"""
import base64
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import settings


def _master() -> AESGCM:
    key = base64.b64decode(settings.master_key)
    if len(key) != 32:
        raise RuntimeError("MASTER_KEY must be 32 bytes, base64 encoded")
    return AESGCM(key)


def new_wrapped_space_key(space_id: str) -> bytes:
    data_key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)
    return nonce + _master().encrypt(nonce, data_key, space_id.encode())


def unwrap_space_key(space_id: str, wrapped: bytes) -> bytes:
    return _master().decrypt(wrapped[:12], wrapped[12:], space_id.encode())


def encrypt_text(data_key: bytes, plaintext: str, item_id: str) -> str:
    nonce = os.urandom(12)
    ct = AESGCM(data_key).encrypt(nonce, plaintext.encode(), item_id.encode())
    return base64.b64encode(nonce + ct).decode()


def decrypt_text(data_key: bytes, token: str, item_id: str) -> str:
    raw = base64.b64decode(token)
    return AESGCM(data_key).decrypt(raw[:12], raw[12:], item_id.encode()).decode()


def encrypt_bytes(data_key: bytes, data: bytes, item_id: str, purpose: str) -> bytes:
    """Encrypt a file (audio, image) for a secured space. `purpose` keeps one item's files apart."""
    nonce = os.urandom(12)
    return nonce + AESGCM(data_key).encrypt(nonce, data, f"{item_id}:{purpose}".encode())


def decrypt_bytes(data_key: bytes, blob: bytes, item_id: str, purpose: str) -> bytes:
    return AESGCM(data_key).decrypt(blob[:12], blob[12:], f"{item_id}:{purpose}".encode())


def encrypt_secret(value: str, purpose: str) -> bytes:
    """Encrypt a small secret (an AI provider's API key) with MASTER_KEY. `purpose` binds it to its row."""
    nonce = os.urandom(12)
    return nonce + _master().encrypt(nonce, value.encode(), purpose.encode())


def decrypt_secret(blob: bytes, purpose: str) -> str:
    return _master().decrypt(blob[:12], blob[12:], purpose.encode()).decode()
