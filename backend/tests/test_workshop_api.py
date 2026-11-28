"""Workshop publish, visibility, reports and the moderation queue."""
import json

import pytest

from conftest import admin_headers, auth, new_token, publish_body, track, workshop_map
from fake_verifier import canonical_map_hash
from storage.models_marbles import WorkshopMapRecord
from storage.services import keys


def get_map(client, map_id, token=None):
    return client.get(f"/v1/marbles/workshop/{map_id}", headers=auth(token or new_token()))


def listing(client, **params):
    query = "&".join(f"{k}={v}" for k, v in params.items())
    res = client.get(f"/v1/marbles/workshop{'?' + query if query else ''}", headers=auth(new_token()))
    assert res.status_code == 200, res.text
    return res.json()


def listed_ids(client):
    return [item["id"] for item in listing(client)["items"]]


def queue(client, status=None):
    url = "/v1/marbles/admin/moderation" + (f"?status={status}" if status else "")
    res = client.get(url, headers=admin_headers())
    assert res.status_code == 200, res.text
    return res.json()["items"]


def report(client, map_id, token=None, reason="broken", note=None):
    body = {"reason": reason}
    if note:
        body["note"] = note
    return client.post(f"/v1/marbles/workshop/{map_id}/report", json=body, headers=auth(token or new_token()))


def stored_map(env, map_id) -> WorkshopMapRecord:
    return WorkshopMapRecord.model_validate(env.store.read_json(keys.workshop_map_key(map_id)))


class TestPublish:
    def test_happy_path(self, client, env):
        token = new_token()
        map_obj = workshop_map("Neon Spiral")
        body = publish_body(map_obj, steps=720, title="  Neon\tSpiral  ", description="Fast.\nVery fast.",
                            tags=["Neon", "fast", "neon"], displayName="Maker")
        res = client.post("/v1/marbles/workshop", json=body, headers=auth(token))
        assert res.status_code == 201, res.text
        data = res.json()
        assert data["status"] == "pending"
        assert data["verifiedTimeSec"] == pytest.approx(12.0) and data["verifiedSteps"] == 720
        assert data["levelId"] == f"workshop:{data['id']}"
        assert data["shareUrl"].endswith(f"/v1/marbles/workshop/{data['id']}")
        assert data["mapHash"] == canonical_map_hash(map_obj)

        record = stored_map(env, data["id"])
        assert record.mapJson == body["mapJson"], "mapJson is stored exactly as sent"
        assert record.title == "Neon Spiral" and record.description == "Fast.\nVery fast."
        assert record.tags == ["neon", "fast"] and record.authorName == "Maker"
        assert token not in json.dumps(record.model_dump(mode="json"))

        # Queued for moderation, playable by link, not listed.
        assert [item["mapId"] for item in queue(client, "pending")] == [data["id"]]
        assert get_map(client, data["id"]).json()["mapJson"] == body["mapJson"]
        assert listed_ids(client) == []

        # The author's solution is the first verified run on workshop:<id>.
        board = client.get(f"/v1/marbles/leaderboards/{data['levelId']}", headers=auth(token)).json()
        assert [(e["runId"], e["steps"], e["displayName"]) for e in board["entries"]] == [(data["runId"], 720, "Maker")]
        encoded = client.get(f"/v1/marbles/leaderboards/workshop%3A{data['id']}", headers=auth(token))  # encodeURIComponent
        assert encoded.status_code == 200 and encoded.json()["entries"] == board["entries"]
        ghost = client.get(f"/v1/marbles/ghosts/{board['entries'][0]['ghostId']}", headers=auth(token)).json()
        assert ghost["levelId"] == data["levelId"]

        # Other players race the published map with the published hash.
        run = {"levelId": data["levelId"], "mapHash": data["mapHash"], "marbleId": "classic_red",
               "inputs": track(700), "claimedSteps": 700}
        res = client.post("/v1/marbles/runs", json=run, headers=auth(new_token()))
        assert res.status_code == 200 and res.json()["rank"] == 1

    def test_share_url_base(self, client, env):
        env.setenv("MARBLES_SHARE_BASE_URL", "https://go.example/marbles/")
        res = client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(new_token()))
        data = res.json()
        assert data["shareUrl"] == f"https://go.example/marbles/?map=workshop:{data['id']}"

    def test_schema_failure_is_422_with_errors(self, client, env):
        bad = {"id": "bad", "name": "Bad", "version": "1.0.0", "spawn": {"x": 0, "y": 2, "z": 0},
               "zones": [{"type": "not_a_zone", "pos": [0, 0, 0]}], "goals": []}
        res = client.post("/v1/marbles/workshop", json=publish_body(bad), headers=auth(new_token()))
        assert res.status_code == 422
        errors = res.json()["detail"]["errors"]
        assert any("not_a_zone" in e for e in errors)
        assert env.store.list_keys("marbles/workshop/") == []

    def test_invalid_json_and_missing_fields(self, client):
        body = publish_body()
        body["mapJson"] = "not json"
        assert client.post("/v1/marbles/workshop", json=body, headers=auth(new_token())).status_code == 400
        no_solution = {"mapJson": json.dumps(workshop_map())}
        assert client.post("/v1/marbles/workshop", json=no_solution, headers=auth(new_token())).status_code == 422

    def test_size_cap(self, client, env):
        env.setenv("MARBLES_WORKSHOP_MAX_BYTES", "100")
        res = client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(new_token()))
        assert res.status_code == 413

    def test_map_without_goal_is_refused(self, client, env):
        goalless = workshop_map()
        del goalless["goal"]
        res = client.post("/v1/marbles/workshop", json=publish_body(goalless), headers=auth(new_token()))
        assert res.status_code == 422

    def test_unwinnable_solution_is_422_and_nothing_stored(self, client, env):
        res = client.post("/v1/marbles/workshop", json=publish_body(finish=False), headers=auth(new_token()))
        assert res.status_code == 422
        assert res.json()["detail"]["reason"].startswith("did-not-finish")
        assert res.json()["detail"]["finished"] is False
        assert env.store.list_keys("marbles/") == []

    def test_wrong_claimed_steps_is_422(self, client, env):
        body = publish_body(steps=600)
        body["solution"]["claimedSteps"] = 601
        res = client.post("/v1/marbles/workshop", json=body, headers=auth(new_token()))
        assert res.status_code == 422 and res.json()["detail"]["reason"].startswith("claimed-steps-mismatch")

    @pytest.mark.parametrize("mode", ["crash", "garbage"])
    def test_verifier_down_is_503_and_nothing_stored(self, client, env, mode):
        env.setenv("FAKE_VERIFIER_MODE", mode)
        res = client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(new_token()))
        assert res.status_code == 503
        assert res.headers.get("Retry-After")
        assert env.store.list_keys("marbles/") == []

    def test_bad_solution_track_is_400(self, client, env):
        body = publish_body()
        body["solution"]["inputs"] = "m3g1:AAAA"
        assert client.post("/v1/marbles/workshop", json=body, headers=auth(new_token())).status_code == 400


class TestVisibility:
    def test_moderation_transitions(self, client, env, publish, moderate):
        map_id = publish()["id"]

        moderate(map_id, "approve", note="Looks good")
        assert listed_ids(client) == [map_id] and queue(client) == []
        record = stored_map(env, map_id)
        assert record.status == "approved" and record.listedAt is not None
        assert record.moderation[-1].note == "Looks good" and record.moderation[-1].at is not None
        assert record.moderation[-1].fromStatus == "pending"
        listed = listing(client)["items"][0]
        assert "mapJson" not in listed and listed["title"] == "My Map"

        moderate(map_id, "approve", expect=409)   # already approved
        moderate(map_id, "reject", expect=409)    # approved maps are removed, not rejected
        moderate(map_id, "remove", note="DMCA")
        assert get_map(client, map_id).status_code == 404
        assert listed_ids(client) == []
        lvl = f"workshop:{map_id}"
        assert client.get(f"/v1/marbles/leaderboards/{lvl}", headers=auth(new_token())).status_code == 404

        # Moderators can restore a mistaken removal.
        moderate(map_id, "approve")
        assert get_map(client, map_id).status_code == 200 and listed_ids(client) == [map_id]

    def test_rejected_maps_are_gone(self, client, env, publish, moderate):
        map_id = publish()["id"]
        moderate(map_id, "reject", note="broken geometry")
        assert get_map(client, map_id).status_code == 404
        assert queue(client) == []
        run = {"levelId": f"workshop:{map_id}", "mapHash": "a" * 64, "marbleId": "classic_red",
               "inputs": track(600), "claimedSteps": 600}
        assert client.post("/v1/marbles/runs", json=run, headers=auth(new_token())).status_code == 404
        assert report(client, map_id).status_code == 404
        moderate(map_id, "reject", expect=409)

    def test_unknown_map_ids(self, client, moderate):
        assert get_map(client, "nope").status_code == 404
        assert get_map(client, "11111111-2222-4333-8444-555555555555").status_code == 404
        moderate("11111111-2222-4333-8444-555555555555", "approve", expect=404)

    def test_listing_is_recent_first_with_cursor(self, client, env, publish, moderate):
        ids = [publish()["id"] for _ in range(5)]
        for map_id in ids:
            moderate(map_id, "approve")
        page1 = listing(client, limit=2)
        page2 = listing(client, limit=2, cursor=page1["nextCursor"])
        page3 = listing(client, limit=2, cursor=page2["nextCursor"])
        got = [i["id"] for p in (page1, page2, page3) for i in p["items"]]
        assert got == list(reversed(ids))
        assert page3["nextCursor"] is None
        assert client.get("/v1/marbles/workshop?cursor=garbage", headers=auth(new_token())).status_code == 400
        assert client.get("/v1/marbles/workshop?sort=popular", headers=auth(new_token())).status_code == 422
        assert client.get("/v1/marbles/workshop?limit=51", headers=auth(new_token())).status_code == 422


class TestReports:
    def test_threshold_flags_approved_map(self, client, env, publish, moderate):
        env.setenv("MARBLES_REPORT_FLAG_THRESHOLD", "3")
        map_id = publish()["id"]
        moderate(map_id, "approve")

        reporters = [new_token() for _ in range(3)]
        for token, reason in zip(reporters[:2], ["spam", "offensive"]):
            assert report(client, map_id, token, reason).status_code == 201
        assert report(client, map_id, reporters[0], "other").status_code == 409  # one report per user per map
        assert listed_ids(client) == [map_id] and stored_map(env, map_id).status == "approved"

        assert report(client, map_id, reporters[2], "offensive", note="rude text").status_code == 201
        record = stored_map(env, map_id)
        assert record.status == "flagged" and record.reportCount == 3
        assert record.moderation[-1].by == "reports"
        assert listed_ids(client) == []
        assert get_map(client, map_id).status_code == 200, "flagged maps stay playable by link"

        flagged = queue(client, "flagged")
        assert [i["mapId"] for i in flagged] == [map_id] and queue(client, "pending") == []
        assert flagged[0]["reportCount"] == 3
        assert flagged[0]["reportReasons"] == {"spam": 1, "offensive": 2}
        assert len(flagged[0]["reports"]) == 3
        assert {r["note"] for r in flagged[0]["reports"]} >= {"rude text"}
        assert all(len(r["reporterKey"]) == 16 for r in flagged[0]["reports"])

        # Re-approval clears the open count; new reporters start from zero.
        moderate(map_id, "approve", note="reports reviewed")
        assert listed_ids(client) == [map_id] and queue(client) == []
        assert stored_map(env, map_id).reportCount == 0
        assert report(client, map_id, reporters[1]).status_code == 409
        for _ in range(2):
            assert report(client, map_id).status_code == 201
        assert stored_map(env, map_id).status == "approved"
        assert report(client, map_id).status_code == 201
        assert stored_map(env, map_id).status == "flagged"

    def test_reports_on_pending_map_update_queue_item(self, client, env, publish):
        env.setenv("MARBLES_REPORT_FLAG_THRESHOLD", "1")
        map_id = publish()["id"]
        assert report(client, map_id, reason="broken").status_code == 201
        assert stored_map(env, map_id).status == "pending"
        item = queue(client, "pending")[0]
        assert item["reportCount"] == 1 and item["reportReasons"] == {"broken": 1}

    def test_report_validation(self, client, publish):
        map_id = publish()["id"]
        res = client.post(f"/v1/marbles/workshop/{map_id}/report", json={"reason": "meh"}, headers=auth(new_token()))
        assert res.status_code == 422
        assert report(client, "11111111-2222-4333-8444-555555555555").status_code == 404
