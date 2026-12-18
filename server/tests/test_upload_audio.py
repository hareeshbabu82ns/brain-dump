import os

os.environ.setdefault("DATABASE_URL", "postgresql://unused")

from app.main import _audio_suffix  # noqa: E402


def test_suffix_keeps_the_file_extension():
    assert _audio_suffix("Voice 012.M4A", "audio/x-m4a") == ".m4a"
    assert _audio_suffix("clip.opus", "application/octet-stream") == ".opus"


def test_suffix_falls_back_to_the_type():
    assert _audio_suffix("blob", "audio/webm;codecs=opus") == ".webm"
    assert _audio_suffix(None, "audio/mp4") == ".m4a"


def test_suffix_ignores_odd_names():
    assert _audio_suffix("../../etc/passwd", None) == ""
    assert _audio_suffix("x.some-very-long-ext", "audio/mpeg") == ".mp3"
