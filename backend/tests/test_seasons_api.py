"""Seasons: admin upsert, listing, current season and standings."""
from datetime import datetime, timedelta, timezone

import pytest

from conftest import admin_headers, auth, new_token, run_body
from storage import clock as storage_clock

T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


def iso(dt: datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


@pytest.fixture
def at(monkeypatch):
    """Set the wall clock services stamp records with."""
    state = {"now": T0}
    monkeypatch.setattr(storage_clock, "utcnow", lambda: state["now"])

    def _set(when: datetime):
        state["now"] = when

    return _set


def put_season(client, season_id, start, end, levels, name="Season", expect=200):
    body = {"name": name, "startsAt": iso(start), "endsAt": iso(end), "levelIds": levels}
    res = client.put(f"/v1/marbles/admin/seasons/{season_id}", json=body, headers=admin_headers())
    assert res.status_code == expect, res.text
    return res.json()


def run(client, token, level_id, steps, name=None):
    body = run_body(level_id, steps)
    if name:
        body["displayName"] = name
    res = client.post("/v1/marbles/runs", json=body, headers=auth(token))
    assert res.status_code == 200 and res.json()["status"] == "verified", res.text
    return res.json()


class TestSeasonAdmin:
    def test_upsert_validation(self, client, at):
        put_season(client, "s1", T0 + timedelta(days=1), T0, ["tutorial"], expect=422)          # ends before start
        put_season(client, "s1", T0, T0 + timedelta(days=1), ["tutorial", "tutorial"], expect=422)
        put_season(client, "s1", T0, T0 + timedelta(days=1), [], expect=422)
        put_season(client, "s1", T0, T0 + timedelta(days=1), ["no_such_level"], expect=422)
        put_season(client, "Bad Id", T0, T0 + timedelta(days=1), ["tutorial"], expect=422)
        body = {"name": "x", "startsAt": "2026-12-01T00:00:00", "endsAt": "2026-12-02T00:00:00", "levelIds": ["tutorial"]}
        assert client.put("/v1/marbles/admin/seasons/s1", json=body, headers=admin_headers()).status_code == 422

    def test_update_keeps_created_at(self, client, env, at):
        put_season(client, "s1", T0, T0 + timedelta(days=7), ["tutorial"], name="First")
        created = env.store.read_json("marbles/seasons/s1.json")["createdAt"]
        at(T0 + timedelta(hours=1))
        season = put_season(client, "s1", T0, T0 + timedelta(days=7), ["tutorial", "jump"], name="Renamed")
        assert season["name"] == "Renamed" and season["levelIds"] == ["tutorial", "jump"]
        stored = env.store.read_json("marbles/seasons/s1.json")
        assert stored["createdAt"] == created and stored["updatedAt"] != created


class TestSeasonReads:
    def test_list_and_current(self, client, at):
        token = new_token()
        assert client.get("/v1/marbles/seasons/current", headers=auth(token)).status_code == 404
        put_season(client, "past", T0 - timedelta(days=30), T0 - timedelta(days=1), ["tutorial"])
        put_season(client, "now", T0 - timedelta(days=1), T0 + timedelta(days=6), ["tutorial"])
        put_season(client, "next", T0 + timedelta(days=6), T0 + timedelta(days=13), ["tutorial"])

        seasons = client.get("/v1/marbles/seasons", headers=auth(token)).json()["seasons"]
        assert [(s["id"], s["status"]) for s in seasons] == [("next", "upcoming"), ("now", "active"), ("past", "ended")]
        assert client.get("/v1/marbles/seasons/current", headers=auth(token)).json()["id"] == "now"

        at(T0 + timedelta(days=20))
        assert client.get("/v1/marbles/seasons/current", headers=auth(token)).status_code == 404

    def test_standings(self, client, at):
        start, end = T0, T0 + timedelta(days=7)
        put_season(client, "s1", start, end, ["tutorial", "jump", "slalom"])
        alice, bob, carol, dave = (new_token() for _ in range(4))

        # Before the window: does not count, even though it is alice's best.
        at(start - timedelta(hours=1))
        run(client, alice, "tutorial", 400, "alice")

        at(start + timedelta(hours=1))
        run(client, alice, "tutorial", 700, "alice")
        run(client, alice, "tutorial", 650, "alice")   # best inside the window
        run(client, alice, "jump", 900, "alice")
        run(client, bob, "tutorial", 600, "bob")
        run(client, bob, "jump", 800, "bob")
        run(client, bob, "slalom", 2000, "bob")        # most levels wins despite more steps
        run(client, carol, "tutorial", 500, "carol")
        at(start + timedelta(hours=2))
        run(client, dave, "tutorial", 650, "dave")
        run(client, dave, "jump", 900, "dave")         # ties alice on (2 levels, 1550); alice finished first

        at(end)                                         # endsAt is exclusive
        run(client, carol, "jump", 100, "carol")
        run(client, carol, "slalom", 100, "carol")

        res = client.get("/v1/marbles/seasons/s1/standings", headers=auth(new_token()))
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["season"]["status"] == "ended" and data["levelCount"] == 3 and data["total"] == 4
        rows = [(e["rank"], e["displayName"], e["levelsFinished"], e["totalSteps"]) for e in data["entries"]]
        assert rows == [
            (1, "bob", 3, 3400),
            (2, "alice", 2, 1550),
            (3, "dave", 2, 1550),
            (4, "carol", 1, 500),
        ]
        alice_levels = data["entries"][1]["levels"]
        assert [(lv["levelId"], lv["steps"]) for lv in alice_levels] == [("tutorial", 650), ("jump", 900)]
        assert all(lv["ghostId"] and lv["runId"] for lv in alice_levels)
        assert data["entries"][0]["totalTimeSec"] == pytest.approx(3400 / 60, abs=0.01)

        limited = client.get("/v1/marbles/seasons/s1/standings?limit=2", headers=auth(new_token())).json()
        assert [e["rank"] for e in limited["entries"]] == [1, 2] and limited["total"] == 4

    def test_unknown_season(self, client):
        assert client.get("/v1/marbles/seasons/nope/standings", headers=auth(new_token())).status_code == 404
        assert client.get("/v1/marbles/seasons/Bad%20Id/standings", headers=auth(new_token())).status_code == 404
