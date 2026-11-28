"""Storage interface: MemoryStorage, GCSStorage (against a fake bucket), selection, imports."""
import os
import subprocess
import sys

import pytest

from conftest import BACKEND
from storage import io as storage_io
from storage.config import Settings, get_settings
from storage.stores import GCSStorage, MemoryStorage, create_storage, get_storage, set_storage


def exercise(store):
    assert store.read_text("a/b.json") is None and store.read_json("a/b.json") is None
    assert not store.exists("a/b.json")
    store.write_json("a/b.json", {"x": [1, 2]})
    store.write_text("a/c.txt", "hello")
    store.write_text("z/d.txt", "other")
    assert store.read_json("a/b.json") == {"x": [1, 2]}
    assert store.read_text("a/c.txt") == "hello"
    assert store.exists("a/c.txt")
    assert store.list_keys("a/") == ["a/b.json", "a/c.txt"]
    assert store.list_keys("") == ["a/b.json", "a/c.txt", "z/d.txt"]
    assert store.delete("a/c.txt") is True and store.delete("a/c.txt") is False
    assert store.list_keys("a/") == ["a/b.json"]


def test_memory_storage():
    store = MemoryStorage()
    exercise(store)
    assert store.content_type("a/b.json") == "application/json"


class _NotFound(Exception):
    pass


class FakeBlob:
    def __init__(self, bucket, name):
        self.bucket, self.name = bucket, name

    def download_as_text(self):
        from google.api_core.exceptions import NotFound
        if self.name not in self.bucket.objects:
            raise NotFound("missing")
        return self.bucket.objects[self.name][0]

    def upload_from_string(self, text, content_type=None):
        self.bucket.objects[self.name] = (text, content_type)

    def exists(self):
        return self.name in self.bucket.objects

    def delete(self):
        from google.api_core.exceptions import NotFound
        if self.name not in self.bucket.objects:
            raise NotFound("missing")
        del self.bucket.objects[self.name]


class FakeBucket:
    def __init__(self):
        self.objects = {}

    def blob(self, name):
        return FakeBlob(self, name)

    def list_blobs(self, prefix=""):
        return [FakeBlob(self, n) for n in sorted(self.objects) if n.startswith(prefix)]


def test_gcs_storage_against_fake_bucket():
    pytest.importorskip("google.api_core.exceptions")
    bucket = FakeBucket()
    store = GCSStorage("test-bucket", bucket=bucket)
    exercise(store)
    assert bucket.objects["a/b.json"][1] == "application/json"
    assert store.describe() == "gcs bucket=test-bucket"


class TestSelection:
    def test_defaults_to_memory_without_bucket(self, monkeypatch):
        monkeypatch.delenv("GCP_BUCKET_NAME", raising=False)
        monkeypatch.delenv("MARBLES_STORAGE", raising=False)
        settings = Settings.from_env()
        assert settings.storage_mode == "memory"
        assert isinstance(create_storage(settings), MemoryStorage)

    def test_defaults_to_gcs_with_bucket(self, monkeypatch):
        monkeypatch.setenv("GCP_BUCKET_NAME", "my-bucket")
        monkeypatch.delenv("MARBLES_STORAGE", raising=False)
        settings = Settings.from_env()
        store = create_storage(settings)
        assert settings.storage_mode == "gcs" and isinstance(store, GCSStorage) and store.bucket_name == "my-bucket"

    def test_memory_can_be_forced_with_bucket_set(self, monkeypatch):
        monkeypatch.setenv("GCP_BUCKET_NAME", "my-bucket")
        monkeypatch.setenv("MARBLES_STORAGE", "memory")
        assert Settings.from_env().storage_mode == "memory"

    def test_invalid_modes(self, monkeypatch):
        monkeypatch.setenv("MARBLES_STORAGE", "s3")
        with pytest.raises(ValueError):
            Settings.from_env()
        monkeypatch.setenv("MARBLES_STORAGE", "gcs")
        monkeypatch.delenv("GCP_BUCKET_NAME", raising=False)
        with pytest.raises(ValueError):
            Settings.from_env()

    def test_get_storage_logs_choice(self, monkeypatch, capsys):
        monkeypatch.delenv("GCP_BUCKET_NAME", raising=False)
        monkeypatch.setenv("MARBLES_STORAGE", "memory")
        get_settings.cache_clear()
        set_storage(None)
        try:
            assert isinstance(get_storage(), MemoryStorage)
            assert "--- STORAGE: memory" in capsys.readouterr().out
        finally:
            set_storage(None)
            get_settings.cache_clear()


def test_legacy_helpers_go_through_storage(env):
    assert storage_io._read_json_sync("songs/_songs.json") == []  # legacy default for missing
    storage_io._write_json_sync("songs/_songs.json", [{"id": "1"}])
    assert env.store.read_json("songs/_songs.json") == [{"id": "1"}]


def test_legacy_routes_and_health_in_memory_mode(client):
    assert client.get("/").json()["provider"].startswith("Memory")
    res = client.get("/api/health")
    if res.status_code == 404:
        pytest.skip("legacy music API disabled in this environment")
    assert res.status_code == 200
    assert res.json()["storage"]["song"] == {"count": 0, "status": "ok"}


def test_app_imports_without_google_packages_or_credentials():
    """Nothing may need GCP at import time: block `google` entirely and boot the app."""
    code = (
        "import sys; sys.modules['google'] = None; sys.modules['google.cloud'] = None\n"
        "from fastapi.testclient import TestClient\n"
        "import storage.main as m\n"
        "with TestClient(m.app) as c:\n"
        "    assert c.get('/').status_code == 200\n"
        "    r = c.get('/v1/marbles/leaderboards/tutorial', headers={'Authorization': 'Bearer 11111111-2222-4333-8444-555555555555'})\n"
        "    assert r.status_code == 200, r.text\n"
        "print('ok')\n"
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GCP_", "GOOGLE_", "MARBLES_"))}
    env["ENABLE_LEGACY_MUSIC_API"] = "0"
    proc = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    assert "--- STORAGE: memory" in proc.stdout and proc.stdout.strip().endswith("ok")


def test_legacy_routes_import_without_credentials():
    pytest.importorskip("python_multipart")
    code = (
        "import storage.main as m\n"
        "paths = m.app.openapi()['paths']\n"
        "assert '/api/songs' in paths and '/v1/marbles/runs' in paths, sorted(paths)\n"
        "print('ok')\n"
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GCP_", "GOOGLE_", "MARBLES_"))}
    env["ENABLE_LEGACY_MUSIC_API"] = "1"
    proc = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
