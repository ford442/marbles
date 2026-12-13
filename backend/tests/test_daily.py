"""Daily course: seed derivation, generate-once, workshop-style serving, failure handling."""
import asyncio
import hashlib
import hmac
import json
import shlex
import sys
import time
from datetime import datetime, timezone

from conftest import FAKE_VERIFIER_CMD, TESTS_DIR, auth, new_token, run_body

from storage.services import daily as daily_service

FAKE_GENERATOR_CMD = f"{shlex.quote(sys.executable)} {shlex.quote(str(TESTS_DIR / 'fake_generator.py'))}"
SALT = "test-salt"
TODAY = "2026-12-13"  # a Sunday


def _freeze(monkeypatch, day: str = TODAY):
    y, m, d = (int(x) for x in day.split("-"))
    monkeypatch.setattr("storage.clock.utcnow", lambda: datetime(y, m, d, 9, 30, tzinfo=timezone.utc))


def _configure(env, tmp_path, **extra):
    log = tmp_path / "generator.log"
    env.setenv("MARBLES_DAILY_SALT", SALT)
    env.setenv("MARBLES_GENERATOR_CMD", FAKE_GENERATOR_CMD)
    env.setenv("FAKE_GENERATOR_LOG", str(log))
    for name, value in extra.items():
        env.setenv(name, value)
    return log


def _calls(log) -> list:
    return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


def test_seed_matches_typescript_vector():
    # Pinned in tests/test_procgen.js too (HMAC-SHA-256, first 4 bytes, big-endian).
    assert daily_service.daily_seed("2026-12-13", "test-salt") == 274360001
    expected = int.from_bytes(hmac.new(b"test-salt", b"marbles-daily/2026-12-13", hashlib.sha256).digest()[:4], "big")
    assert expected == 274360001
    assert daily_service.daily_seed("2026-12-14", "test-salt") != 274360001
    assert daily_service.daily_seed("2026-12-13", "other") != 274360001


def test_difficulty_follows_the_weekday():
    assert daily_service.daily_difficulty("2026-12-13") == 5  # Sunday
    assert [daily_service.daily_difficulty(f"2026-12-{d:02d}") for d in range(14, 21)] == [2, 2, 3, 3, 4, 4, 5]


def test_map_id_is_a_uuid_derived_from_the_salt():
    a = daily_service.daily_map_id("2026-12-13", "s1")
    assert a == daily_service.daily_map_id("2026-12-13", "s1")
    assert a != daily_service.daily_map_id("2026-12-13", "s2")
    assert a != daily_service.daily_map_id("2026-12-14", "s1")
    assert len(a) == 36


def test_not_configured(client, env, monkeypatch):
    _freeze(monkeypatch)
    env.setenv("MARBLES_DAILY_SALT", None)
    assert client.get("/v1/marbles/daily").status_code == 503


def test_generated_once_and_served_like_a_workshop_map(client, env, monkeypatch, tmp_path):
    _freeze(monkeypatch)
    log = _configure(env, tmp_path)
    res = client.get("/v1/marbles/daily")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["date"] == TODAY
    assert body["levelId"] == f"workshop:{body['mapId']}"
    assert body["difficulty"] == "extreme"
    assert body["title"] == f"Daily Course {TODAY}"
    assert body["verifiedSteps"] == 600

    # The generator was asked for exactly the HMAC seed, the weekday difficulty and a clean id.
    (call,) = _calls(log)
    assert call["seed"] == daily_service.daily_seed(TODAY, SALT)
    assert call["difficulty"] == 5
    assert call["id"] == "daily_20261213"

    # Second request, and the explicit-date route, reuse the stored map: no second generation.
    assert client.get("/v1/marbles/daily").json() == body
    assert client.get(f"/v1/marbles/daily/{TODAY}").json() == body
    assert len(_calls(log)) == 1

    # It is an ordinary workshop map: fetchable by id, playable by anyone...
    got = client.get(f"/v1/marbles/workshop/{body['mapId']}", headers=auth(new_token()))
    assert got.status_code == 200
    assert json.loads(got.json()["mapJson"])["id"] == "daily_20261213"
    # ...but not part of the community listing or moderation queue.
    assert client.get("/v1/marbles/workshop", headers=auth(new_token())).json()["items"] == []

    # And it has its own leaderboard: a ranked run on it is accepted and ranked.
    alice = new_token()
    run = client.post("/v1/marbles/runs", json=run_body(body["levelId"], mapHash=body["mapHash"]), headers=auth(alice))
    assert run.status_code in (200, 201), run.text
    board = client.get(f"/v1/marbles/leaderboards/{body['levelId']}", headers=auth(alice)).json()
    assert [row["rank"] for row in board["entries"]] == [1]


def test_each_day_gets_its_own_course(client, env, monkeypatch, tmp_path):
    log = _configure(env, tmp_path)
    _freeze(monkeypatch, "2026-12-13")
    a = client.get("/v1/marbles/daily").json()
    _freeze(monkeypatch, "2026-12-14")
    b = client.get("/v1/marbles/daily").json()
    assert a["mapId"] != b["mapId"]
    assert [c["difficulty"] for c in _calls(log)] == [5, 2]
    # Yesterday is still reachable (and not regenerated).
    assert client.get("/v1/marbles/daily/2026-12-13").json()["mapId"] == a["mapId"]
    assert len(_calls(log)) == 2


def test_date_limits(client, env, monkeypatch, tmp_path):
    _freeze(monkeypatch)
    _configure(env, tmp_path)
    assert client.get("/v1/marbles/daily/2026-12-14").status_code == 404   # the future
    assert client.get("/v1/marbles/daily/2026-10-01").status_code == 404   # too old
    assert client.get("/v1/marbles/daily/13-12-2026").status_code == 400
    assert client.get("/v1/marbles/daily/2026-02-30").status_code == 400


def test_concurrent_first_requests_generate_once(env, monkeypatch, tmp_path):
    _freeze(monkeypatch)
    log = _configure(env, tmp_path)

    async def go():
        return await asyncio.gather(*(daily_service.get_daily(None, "http://test/") for _ in range(4)))

    results = asyncio.run(go())
    assert len({r.mapId for r in results}) == 1
    assert len(_calls(log)) == 1


def test_generator_rejection_is_a_503_and_retried_later(client, env, monkeypatch, tmp_path):
    _freeze(monkeypatch)
    log = _configure(env, tmp_path, FAKE_GENERATOR_MODE="reject")
    res = client.get("/v1/marbles/daily")
    assert res.status_code == 503
    assert res.headers["Retry-After"] == "60"
    assert client.get("/v1/marbles/workshop", headers=auth(new_token())).json()["items"] == []
    # A hammering client doesn't start another generation inside the back-off...
    assert client.get("/v1/marbles/daily").status_code == 503
    assert len(_calls(log)) == 1
    # ...and once it passes (and the generator works again) the course appears.
    env.setenv("FAKE_GENERATOR_MODE", "normal")
    real = time.monotonic
    monkeypatch.setattr(time, "monotonic", lambda: real() + 120)
    assert client.get("/v1/marbles/daily").status_code == 200
    assert len(_calls(log)) == 2


def test_generator_crash_is_a_503(client, env, monkeypatch, tmp_path):
    _freeze(monkeypatch)
    _configure(env, tmp_path, FAKE_GENERATOR_MODE="crash")
    assert client.get("/v1/marbles/daily").status_code == 503


def test_unverifiable_solution_stores_nothing(client, env, monkeypatch, tmp_path):
    _freeze(monkeypatch)
    _configure(env, tmp_path, FAKE_VERIFIER_FINISH="0")
    # The fake generator's track says finish=true; make the *verifier* disagree.
    env.setenv("MARBLES_VERIFIER_CMD", FAKE_VERIFIER_CMD)
    env.setenv("FAKE_VERIFIER_MODE", "crash")
    assert client.get("/v1/marbles/daily").status_code == 503
    env.setenv("FAKE_VERIFIER_MODE", "normal")
    real = time.monotonic
    monkeypatch.setattr(time, "monotonic", lambda: real() + 120)
    assert client.get("/v1/marbles/daily").status_code == 200
