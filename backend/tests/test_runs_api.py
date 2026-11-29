"""Verified runs, leaderboards, ghosts and re-verification (fake verifier)."""
import asyncio
import json
import time

import pytest

from conftest import (
    admin_headers,
    auth,
    level_hash,
    new_token,
    run_body,
    track,
)
from storage.models_marbles import RunRecord, RunSubmitPayload
from storage.services import keys, runs as runs_service
from storage.services.marbles import validate_replay_blob


def submit(client, token, **kwargs):
    return client.post("/v1/marbles/runs", json=run_body(**kwargs), headers=auth(token))


def board(client, level_id="tutorial", limit=None, token=None):
    url = f"/v1/marbles/leaderboards/{level_id}" + (f"?limit={limit}" if limit else "")
    res = client.get(url, headers=auth(token or new_token()))
    assert res.status_code == 200, res.text
    return res.json()


def stored_run(env, run_id) -> RunRecord:
    return RunRecord.model_validate(env.store.read_json(keys.run_key(run_id)))


class TestSubmit:
    def test_verified_run_is_ranked_with_server_ghost(self, client, env):
        token = new_token()
        res = submit(client, token, steps=600, displayName="Ada")
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["status"] == "verified"
        assert body["steps"] == 600 and body["timeSec"] == pytest.approx(10.0)
        assert body["rank"] == 1 and body["personalBest"] is True and body["reason"] is None

        record = stored_run(env, body["runId"])
        assert record.status == "verified" and record.verifierVersion == "fake-1"
        assert record.worldHash == [12345, 67890]
        assert token not in json.dumps(record.model_dump(mode="json")), "raw device token must not be stored"

        ghost = client.get(f"/v1/marbles/ghosts/{body['ghostId']}", headers=auth(token)).json()
        assert ghost["levelId"] == "tutorial" and ghost["runId"] == body["runId"]
        assert ghost["displayName"] == "Ada" and ghost["steps"] == 600 and ghost["marbleId"] == "classic_red"
        validate_replay_blob(ghost["blob"], "tutorial")  # header carries the levelId we passed

    def test_verifier_receives_resolved_map_and_level_id(self, client, env, tmp_path):
        log = tmp_path / "requests.log"
        env.setenv("FAKE_VERIFIER_LOG", str(log))
        assert submit(client, new_token(), steps=600).status_code == 200
        request = json.loads(log.read_text().splitlines()[-1])
        assert request["levelId"] == "tutorial"
        assert request["map"]["id"] == "tutorial" and "zones" in request["map"]
        assert request["marbleId"] == "classic_red" and request["claimedSteps"] == 600
        assert request["inputs"].startswith("m3i1:")

    def test_claimed_steps_mismatch_is_rejected_not_ranked(self, client, env):
        res = submit(client, new_token(), steps=600, claimed=550)
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "rejected" and body["rank"] is None and body["ghostId"] is None
        assert body["reason"].startswith("claimed-steps-mismatch")
        assert stored_run(env, body["runId"]).status == "rejected"
        assert board(client)["entries"] == []

    def test_unfinished_run_is_rejected(self, client):
        body = {**run_body(steps=600), "inputs": track(600, finish=False)}
        res = client.post("/v1/marbles/runs", json=body, headers=auth(new_token()))
        assert res.status_code == 200 and res.json()["status"] == "rejected"
        assert res.json()["reason"].startswith("did-not-finish")

    def test_map_hash_mismatch_is_409_and_not_stored(self, client, env):
        res = submit(client, new_token(), steps=600, mapHash="0" * 64)
        assert res.status_code == 409
        assert res.json()["detail"]["reason"] == "map-hash-mismatch"
        assert res.json()["detail"]["mapHash"] == level_hash("tutorial")
        assert env.store.list_keys("marbles/runs/") == []

    def test_verifier_crash_stores_pending(self, client, env):
        env.setenv("FAKE_VERIFIER_MODE", "crash")
        res = submit(client, new_token(), steps=600)
        assert res.status_code == 202
        body = res.json()
        assert body["status"] == "pending" and body["reason"] == "verifier-unavailable"
        assert body["rank"] is None and body["steps"] is None
        record = stored_run(env, body["runId"])
        assert record.status == "pending" and "status 3" in record.lastError
        assert env.store.exists(keys.pending_run_key(body["runId"]))
        assert board(client)["entries"] == []

    @pytest.mark.parametrize("mode", ["garbage", "badshape"])
    def test_unparsable_verifier_output_stores_pending(self, client, env, mode):
        env.setenv("FAKE_VERIFIER_MODE", mode)
        res = submit(client, new_token(), steps=600)
        assert res.status_code == 202 and res.json()["status"] == "pending"

    def test_verifier_timeout_kills_and_stores_pending(self, client, env):
        env.setenv("FAKE_VERIFIER_MODE", "hang")
        env.setenv("MARBLES_VERIFIER_TIMEOUT_S", "0.5")
        started = time.monotonic()
        res = submit(client, new_token(), steps=600)
        assert time.monotonic() - started < 10
        assert res.status_code == 202 and res.json()["status"] == "pending"
        assert "timed out" in stored_run(env, res.json()["runId"]).lastError

    def test_missing_verifier_binary_stores_pending(self, client, env):
        env.setenv("MARBLES_VERIFIER_CMD", "/nonexistent/node-verifier")
        res = submit(client, new_token(), steps=600)
        assert res.status_code == 202 and res.json()["status"] == "pending"

    def test_ghost_with_wrong_header_level_is_dropped_but_run_verified(self, client, env):
        env.setenv("FAKE_VERIFIER_GHOST_LEVEL", "some_other_level")
        body = submit(client, new_token(), steps=600).json()
        assert body["status"] == "verified" and body["ghostId"] is None
        assert board(client)["entries"][0]["ghostId"] is None

    def test_input_track_checks_happen_before_the_verifier(self, client, env, tmp_path):
        log = tmp_path / "requests.log"
        env.setenv("FAKE_VERIFIER_LOG", str(log))
        token = new_token()
        cases = [
            ({"inputs": "m3g1:AAAA"}, 400),            # wrong prefix
            ({"inputs": "m3i1:not base64!!"}, 400),    # bad encoding
            ({"inputs": "m3i1:"}, 400),                # empty
            ({"marbleId": "no_such_marble"}, 400),
            ({"levelId": "no_such_level"}, 404),
            ({"levelId": "Bad Level!"}, 422),
            ({"claimedSteps": 0}, 422),
            ({"mapHash": "xyz"}, 422),
        ]
        for override, status in cases:
            body = {**run_body(steps=600), **override}
            res = client.post("/v1/marbles/runs", json=body, headers=auth(token))
            assert res.status_code == status, (override, res.text)
        env.setenv("MARBLES_RUN_MAX_BYTES", "16")
        res = client.post("/v1/marbles/runs", json=run_body(steps=600), headers=auth(token))
        assert res.status_code == 413
        assert not log.exists(), "the verifier must not be spawned for invalid submissions"

    def test_goalless_level_is_refused(self, client):
        body = {**run_body(steps=600), "levelId": "sandbox", "mapHash": "0" * 64}
        res = client.post("/v1/marbles/runs", json=body, headers=auth(new_token()))
        assert res.status_code == 400

    def test_requires_device_token(self, client):
        assert client.post("/v1/marbles/runs", json=run_body(steps=600)).status_code in (401, 422)
        res = client.post("/v1/marbles/runs", json=run_body(steps=600), headers={"Authorization": "Bearer nope"})
        assert res.status_code == 401

    def test_run_status_is_visible_to_its_submitter_only(self, client):
        token = new_token()
        run_id = submit(client, token, steps=600).json()["runId"]
        mine = client.get(f"/v1/marbles/runs/{run_id}", headers=auth(token))
        assert mine.status_code == 200
        assert mine.json()["status"] == "verified" and mine.json()["rank"] == 1 and mine.json()["levelId"] == "tutorial"
        assert client.get(f"/v1/marbles/runs/{run_id}", headers=auth(new_token())).status_code == 404


class TestLeaderboard:
    def test_ordering_best_per_user_and_limit(self, client, env):
        alice, bob, carol = new_token(), new_token(), new_token()
        assert submit(client, alice, steps=700, displayName="alice").json()["rank"] == 1
        assert submit(client, bob, steps=650, displayName="bob").json()["rank"] == 1
        slower = submit(client, alice, steps=900, displayName="alice").json()
        assert slower["status"] == "verified" and slower["personalBest"] is False and slower["rank"] is None
        faster = submit(client, alice, steps=600, displayName="alice").json()
        assert faster["personalBest"] is True and faster["rank"] == 1
        assert submit(client, carol, steps=650, displayName="carol").json()["rank"] == 3  # tie: earlier bob wins

        data = board(client)
        assert data["total"] == 3
        assert [(e["displayName"], e["steps"], e["rank"]) for e in data["entries"]] == [
            ("alice", 600, 1), ("bob", 650, 2), ("carol", 650, 3),
        ]
        assert data["entries"][0]["runId"] == faster["runId"]
        assert len({e["playerKey"] for e in data["entries"]}) == 3
        assert all(len(e["playerKey"]) == 16 for e in data["entries"])
        assert not any(t in json.dumps(data) for t in (alice, bob, carol))

        limited = board(client, limit=2)
        assert [e["rank"] for e in limited["entries"]] == [1, 2] and limited["total"] == 3
        assert client.get("/v1/marbles/leaderboards/tutorial?limit=51", headers=auth(alice)).status_code == 422
        assert client.get("/v1/marbles/leaderboards/tutorial?limit=0", headers=auth(alice)).status_code == 422

    def test_default_limit_is_10(self, client, env):
        for i in range(12):
            assert submit(client, new_token(), steps=600 + i).json()["status"] == "verified"
        data = board(client)
        assert len(data["entries"]) == 10 and data["total"] == 12
        assert [e["steps"] for e in data["entries"]] == list(range(600, 610))

    def test_unknown_or_malformed_levels(self, client):
        assert board(client, "volcano_run")["entries"] == []
        assert client.get("/v1/marbles/leaderboards/Not%20A%20Level", headers=auth(new_token())).status_code == 404

    def test_legacy_unverified_boards_are_not_served(self, client, env):
        env.store.write_json("marbles/leaderboards/tutorial.json", [
            {"ghostId": "g", "userId": new_token(), "bestTime": 0.1, "displayName": "cheater", "submittedAt": "x"},
        ])
        assert board(client)["entries"] == []

    def test_concurrent_submissions_keep_every_player(self, env):
        """Leaderboard writes are read-modify-write under INDEX_LOCK."""
        tokens = [new_token() for _ in range(8)]

        async def scenario():
            payloads = [RunSubmitPayload.model_validate(run_body(steps=600 + i)) for i in range(len(tokens))]
            return await asyncio.gather(*(runs_service.submit_run(t, p) for t, p in zip(tokens, payloads)))

        results = asyncio.run(scenario())
        assert all(status == 200 and resp.status == "verified" for resp, status in results)

        async def read():
            return await runs_service.get_leaderboard("tutorial", 50)

        data = asyncio.run(read())
        assert data.total == len(tokens)
        assert [e.steps for e in data.entries] == sorted(600 + i for i in range(len(tokens)))
        ledger = runs_service.load_ledger_sync("tutorial")
        assert len(ledger.runs) == len(tokens)


class TestGhosts:
    def test_legacy_ghost_upload_is_gone(self, client):
        res = client.post("/v1/marbles/ghosts", json={"levelId": "tutorial", "bestTime": 1, "blob": "m3g1:AAAA"},
                          headers=auth(new_token()))
        assert res.status_code == 410
        assert "/v1/marbles/runs" in res.json()["detail"]
        assert client.post("/v1/marbles/ghosts").status_code == 410

    def test_unknown_and_legacy_ghosts_404(self, client, env):
        token = new_token()
        assert client.get("/v1/marbles/ghosts/not-a-uuid", headers=auth(token)).status_code == 404
        legacy_id = "11111111-2222-4333-8444-555555555555"
        env.store.write_json(f"marbles/ghosts/{legacy_id}.meta.json", {"ghostId": legacy_id, "levelId": "tutorial", "bestTime": 1})
        env.store.write_text(f"marbles/ghosts/{legacy_id}.txt", "m3g1:AAAA")
        assert client.get(f"/v1/marbles/ghosts/{legacy_id}", headers=auth(token)).status_code == 404


class TestReverify:
    def test_pending_runs_are_verified_later(self, client, env):
        env.setenv("FAKE_VERIFIER_MODE", "crash")
        token = new_token()
        good = submit(client, token, steps=640).json()
        bad = submit(client, new_token(), steps=600, claimed=599).json()
        assert good["status"] == bad["status"] == "pending"

        # Still down: runs stay pending, attempts recorded.
        res = client.post("/v1/marbles/admin/runs/reverify", headers=admin_headers())
        assert res.status_code == 200, res.text
        assert res.json()["pending"] >= 1 and res.json()["remaining"] == 2
        assert stored_run(env, good["runId"]).attempts >= 2

        env.setenv("FAKE_VERIFIER_MODE", None)
        res = client.post("/v1/marbles/admin/runs/reverify", json={"limit": 10}, headers=admin_headers())
        data = res.json()
        assert (data["processed"], data["verified"], data["rejected"], data["remaining"]) == (2, 1, 1, 0)
        by_id = {r["runId"]: r for r in data["results"]}
        assert by_id[bad["runId"]]["reason"].startswith("claimed-steps-mismatch")

        entries = board(client)["entries"]
        assert [e["runId"] for e in entries] == [good["runId"]]
        status = client.get(f"/v1/marbles/runs/{good['runId']}", headers=auth(token)).json()
        assert status["status"] == "verified" and status["rank"] == 1 and status["ghostId"]
        assert not env.store.list_keys(keys.RUN_PENDING_PREFIX)

    def test_reverify_rejects_runs_whose_map_changed(self, client, env):
        env.setenv("FAKE_VERIFIER_MODE", "crash")
        run_id = submit(client, new_token(), steps=600).json()["runId"]
        env.setenv("FAKE_VERIFIER_MODE", None)
        env.setenv("FAKE_VERIFIER_MAP_HASH", "f" * 64)  # level was edited since submission
        data = client.post("/v1/marbles/admin/runs/reverify", headers=admin_headers()).json()
        assert data["results"] == [{"runId": run_id, "status": "rejected", "reason": "map-hash-mismatch"}]
        assert board(client)["entries"] == []

    def test_reverify_can_target_run_ids(self, client, env):
        env.setenv("FAKE_VERIFIER_MODE", "crash")
        first = submit(client, new_token(), steps=600).json()["runId"]
        second = submit(client, new_token(), steps=610).json()["runId"]
        env.setenv("FAKE_VERIFIER_MODE", None)
        data = client.post("/v1/marbles/admin/runs/reverify", json={"runIds": [second]}, headers=admin_headers()).json()
        assert [r["runId"] for r in data["results"]] == [second] and data["remaining"] == 1
        assert stored_run(env, first).status == "pending"
