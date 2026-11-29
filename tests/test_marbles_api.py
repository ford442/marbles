"""Unit tests for Marbles cloud merge and replay validation."""
import base64
import sys
import unittest
from pathlib import Path

# Allow importing storage package from repo root
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from storage.models_marbles import CampaignSavePayload, MapHeader
from storage.services.marbles import (
    REPLAY_MAGIC,
    REPLAY_PREFIX,
    REPLAY_VERSION,
    clean_display_name,
    clean_text,
    merge_campaign_save,
    merge_level_progress,
    parse_replay_header,
    validate_input_track,
    validate_replay_blob,
    validate_workshop_map_json,
)
from fastapi import HTTPException
import json


def _minimal_replay_blob(level_id: str = "tutorial") -> str:
    level_bytes = level_id.encode("utf-8")
    header = bytearray()
    header.extend(REPLAY_MAGIC)
    header.append(REPLAY_VERSION)
    header.append(len(level_bytes))
    header.extend(level_bytes)
    header.extend((0).to_bytes(2, "little"))  # frame count
    header.extend((0).to_bytes(2, "little"))  # duration ms
    b64 = base64.b64encode(bytes(header)).decode("ascii")
    return REPLAY_PREFIX + b64


class TestMergeProgress(unittest.TestCase):
    def test_merge_level_best_time(self):
        merged = merge_level_progress(
            {"completed": True, "bestTime": 40, "medal": "silver"},
            {"completed": True, "bestTime": 32, "medal": "bronze"},
        )
        self.assertEqual(merged["bestTime"], 32)
        self.assertEqual(merged["medal"], "silver")

    def test_merge_campaign_unlocks(self):
        incoming = CampaignSavePayload(
            version=1,
            freePlay=False,
            unlockedChapters=["tutorial"],
            unlockedMarbles=["classic_red"],
            levels={},
            revision=1,
        )
        existing = {
            "version": 1,
            "freePlay": True,
            "unlockedChapters": ["tutorial", "classic"],
            "unlockedMarbles": ["classic_blue"],
            "levels": {"tutorial": {"completed": True, "bestTime": 25, "medal": "gold"}},
            "revision": 3,
        }
        merged = merge_campaign_save(incoming, existing)
        self.assertTrue(merged["freePlay"])
        self.assertIn("classic", merged["unlockedChapters"])
        self.assertIn("classic_blue", merged["unlockedMarbles"])
        self.assertEqual(merged["levels"]["tutorial"]["bestTime"], 25)
        self.assertEqual(merged["revision"], 4)


class TestReplayValidation(unittest.TestCase):
    def test_valid_blob(self):
        blob = _minimal_replay_blob("tutorial")
        validate_replay_blob(blob, "tutorial")

    def test_rejects_bad_prefix(self):
        with self.assertRaises(HTTPException) as ctx:
            validate_replay_blob("bad:data", "tutorial")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_level_mismatch(self):
        blob = _minimal_replay_blob("other")
        with self.assertRaises(HTTPException) as ctx:
            validate_replay_blob(blob, "tutorial")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_header_level_for_workshop_ids(self):
        level_id = "workshop:11111111-2222-4333-8444-555555555555"
        self.assertEqual(parse_replay_header(_minimal_replay_blob(level_id)), level_id)

    def test_size_cap_is_overridable_for_server_ghosts(self):
        blob = _minimal_replay_blob("tutorial")
        with self.assertRaises(HTTPException) as ctx:
            parse_replay_header(blob, max_bytes=8)
        self.assertEqual(ctx.exception.status_code, 413)


class TestInputTrackValidation(unittest.TestCase):
    def test_accepts_m3i1_base64(self):
        validate_input_track("m3i1:" + base64.b64encode(b"\x01\x02\x03").decode("ascii"))

    def test_rejects_bad_tracks(self):
        for bad in ("m3g1:AAAA", "m3i1:", "m3i1:***", "AAAA"):
            with self.assertRaises(HTTPException, msg=bad) as ctx:
                validate_input_track(bad)
            self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_oversized_track(self):
        with self.assertRaises(HTTPException) as ctx:
            validate_input_track("m3i1:" + "A" * 70000)
        self.assertEqual(ctx.exception.status_code, 413)


class TestTextCleaning(unittest.TestCase):
    def test_display_name(self):
        self.assertEqual(clean_display_name("  Ada\u0000 \t Lovelace ", "abcd1234"), "Ada Lovelace")
        self.assertEqual(clean_display_name("​", "abcd1234"), "Player-ABCD")
        self.assertEqual(len(clean_display_name("x" * 100, "abcd1234")), 32)

    def test_multiline(self):
        self.assertEqual(clean_text(" a \n\n b\u0007 ", 50, multiline=True), "a\n\nb")


class TestMapHeader(unittest.TestCase):
    def test_reads_server_fields_and_keeps_the_rest(self):
        header = MapHeader.model_validate({
            "id": "m", "name": "M", "schemaVersion": 2, "zones": [], "spawn": [0, 1, 0],
            "goal": {"pos": [0, 0, 0], "size": [1, 1, 1]}, "camera": {"mode": "orbit"},
        })
        self.assertTrue(header.has_finish)
        self.assertEqual(header.model_dump()["camera"], {"mode": "orbit"})
        self.assertFalse(MapHeader.model_validate({"id": "s", "name": "S", "zones": [], "spawn": {}, "goalless": True}).has_finish)


class TestWorkshopValidation(unittest.TestCase):
    def test_accepts_valid_map_json(self):
        map_json = json.dumps({
            "id": "my_map", "name": "My Map", "version": "1.0.0", "schemaVersion": 2,
            "zones": [{"type": "box", "pos": [0, 0, 0], "size": [10, 0.5, 30]}, {"type": "goal", "pos": [0, 0.5, 12]}],
            "spawn": [0, 2, -12],
            "goal": {"pos": [0, 1, 12], "size": [4, 3, 4]},
        })
        data = validate_workshop_map_json(map_json)
        self.assertEqual(data["id"], "my_map")

    def test_rejects_schema_violations(self):
        bad = {
            "id": "bad", "name": "Bad", "version": "1.0.0",
            "zones": [{"type": "box", "pos": [0, 0, 0], "size": [10, 0.5, 30]}, {"type": "not_a_zone", "pos": [0, 0, 0]}],
            "spawn": {"x": 0, "y": 2, "z": 0},
            "goals": [],
        }
        with self.assertRaises(HTTPException) as ctx:
            validate_workshop_map_json(json.dumps(bad))
        self.assertEqual(ctx.exception.status_code, 422)
        errors = ctx.exception.detail["errors"]
        self.assertTrue(any("schemaVersion" in e for e in errors), errors)
        self.assertTrue(any("not_a_zone" in e for e in errors), errors)

    def test_rejects_invalid_json(self):
        with self.assertRaises(HTTPException) as ctx:
            validate_workshop_map_json("not json")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_missing_zones_or_spawn(self):
        with self.assertRaises(HTTPException) as ctx:
            validate_workshop_map_json(json.dumps({"id": "x"}))
        self.assertEqual(ctx.exception.status_code, 400)

    def test_rejects_oversized_payload(self):
        huge = json.dumps({"zones": ["x" * 3_000_000], "spawn": {}})
        with self.assertRaises(HTTPException) as ctx:
            validate_workshop_map_json(huge)
        self.assertEqual(ctx.exception.status_code, 413)


if __name__ == "__main__":
    unittest.main()
