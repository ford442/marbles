"""Shared fixtures for the Marbles API tests (MemoryStorage + fake verifier).

Run from the repo root:
    python -m pytest backend/tests tests/test_marbles_api.py -q
"""
import base64
import json
import os
import shlex
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

BACKEND = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND.parent
TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(TESTS_DIR))

from fastapi.testclient import TestClient  # noqa: E402

from fake_verifier import canonical_map_hash  # noqa: E402
from storage.config import get_settings, reload_settings  # noqa: E402
from storage.ratelimit import TokenBucketLimiter, set_rate_limiter  # noqa: E402
from storage.stores import MemoryStorage, set_storage  # noqa: E402

FAKE_VERIFIER = TESTS_DIR / "fake_verifier.py"
FAKE_VERIFIER_CMD = f"{shlex.quote(sys.executable)} {shlex.quote(str(FAKE_VERIFIER))}"
ADMIN_TOKEN = "test-admin-token"

# Env vars a developer's shell might carry that would change test behaviour.
_SCRUBBED_PREFIXES = ("FAKE_VERIFIER_", "MARBLES_RATE_")
_SCRUBBED = (
    "GCP_BUCKET_NAME", "MARBLES_TRUST_PROXY", "MARBLES_REPORT_FLAG_THRESHOLD", "MARBLES_SHARE_BASE_URL",
    "MARBLES_RUN_MAX_BYTES", "MARBLES_WORKSHOP_MAX_BYTES", "MARBLES_GHOST_MAX_BYTES", "MARBLES_ASSETS_DIR",
    "MARBLES_VERIFIER_CONCURRENCY",
)


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def new_token() -> str:
    return str(uuid.uuid4())


def auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def admin_headers(token: str = ADMIN_TOKEN) -> dict:
    return {"X-Admin-Token": token}


def track(steps: int = 600, finish: bool = True) -> str:
    """An m3i1: input track the fake verifier replays to `steps` steps."""
    raw = json.dumps({"steps": steps, "finish": finish}).encode("utf-8")
    return "m3i1:" + base64.b64encode(raw).decode("ascii")


def manifest_map(level_id: str) -> dict:
    manifest = json.loads((REPO_ROOT / "assets" / "manifest.json").read_text(encoding="utf-8"))
    path = REPO_ROOT / "assets" / manifest["maps"][level_id]["file"]
    return json.loads(path.read_text(encoding="utf-8"))


def level_hash(level_id: str) -> str:
    return canonical_map_hash(manifest_map(level_id))


def workshop_map(name: str = "My Map", map_id: str = "my_map") -> dict:
    return {
        "id": map_id,
        "name": name,
        "version": "1.0.0",
        "schemaVersion": 2,
        "zones": [
            {"type": "box", "pos": [0, 0, 0], "size": [10, 0.5, 30]},
            {"type": "goal", "pos": [0, 0.5, 12]},
        ],
        "spawn": [0, 2, -12],
        "goal": {"pos": [0, 1, 12], "size": [4, 3, 4]},
    }


def publish_body(map_obj: dict | None = None, steps: int = 600, finish: bool = True, **extra) -> dict:
    body = {
        "mapJson": json.dumps(map_obj or workshop_map()),
        "solution": {"marbleId": "classic_red", "inputs": track(steps, finish), "claimedSteps": steps},
    }
    body.update(extra)
    return body


def run_body(level_id: str = "tutorial", steps: int = 600, claimed: int | None = None, **extra) -> dict:
    body = {
        "levelId": level_id,
        "mapHash": level_hash(level_id) if not level_id.startswith("workshop:") else extra.pop("mapHash"),
        "marbleId": "classic_red",
        "inputs": track(steps),
        "claimedSteps": steps if claimed is None else claimed,
    }
    body.update(extra)
    return body


@pytest.fixture
def env(monkeypatch):
    for name in list(os.environ):
        if name.startswith(_SCRUBBED_PREFIXES) or name in _SCRUBBED:
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("MARBLES_STORAGE", "memory")
    monkeypatch.setenv("MARBLES_VERIFIER_CMD", FAKE_VERIFIER_CMD)
    monkeypatch.setenv("MARBLES_VERIFIER_TIMEOUT_S", "20")
    monkeypatch.setenv("MARBLES_ADMIN_TOKEN", ADMIN_TOKEN)

    store = MemoryStorage()
    set_storage(store)
    clock = FakeClock()
    set_rate_limiter(TokenBucketLimiter(clock=clock))
    reload_settings()

    def setenv(name: str, value: str | None) -> None:
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)
        reload_settings()

    yield SimpleNamespace(store=store, clock=clock, setenv=setenv)

    set_storage(None)
    set_rate_limiter(TokenBucketLimiter())
    get_settings.cache_clear()


@pytest.fixture
def client(env):
    from storage.main import app

    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def publish(client):
    """Publish a workshop map; returns the response JSON."""

    def _publish(token: str | None = None, map_obj: dict | None = None, steps: int = 600, **extra) -> dict:
        res = client.post("/v1/marbles/workshop", json=publish_body(map_obj, steps, **extra), headers=auth(token or new_token()))
        assert res.status_code == 201, res.text
        return res.json()

    return _publish


@pytest.fixture
def moderate(client):
    def _moderate(map_id: str, action: str, note: str | None = None, expect: int = 200):
        body = {"action": action}
        if note is not None:
            body["note"] = note
        res = client.post(f"/v1/marbles/admin/moderation/{map_id}", json=body, headers=admin_headers())
        assert res.status_code == expect, res.text
        return res.json()

    return _moderate
