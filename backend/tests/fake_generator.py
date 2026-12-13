#!/usr/bin/env python3
"""Stand-in for server/generate-course.mjs in the backend tests.

One JSON request on stdin ({seed, difficulty, id, name, marbleId}), one JSON
response on stdout. The "course" is the small workshop test map renamed per the
request, with an `m3i1:` track the fake verifier replays to 600 steps.

FAKE_GENERATOR_MODE: normal (default) | reject (ok=false) | crash (exit 3) | hang.
FAKE_GENERATOR_LOG: append each raw request (one per line) to this file.
"""
import base64
import json
import os
import sys
import time


def main() -> int:
    raw = sys.stdin.read()
    log_path = os.environ.get("FAKE_GENERATOR_LOG")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(raw.replace("\n", " ") + "\n")
    mode = os.environ.get("FAKE_GENERATOR_MODE", "normal")
    if mode == "crash":
        print("fake generator: simulated crash", file=sys.stderr)
        return 3
    if mode == "hang":
        time.sleep(60)
        return 0
    req = json.loads(raw)
    if mode == "reject":
        print(json.dumps({"ok": False, "seed": req["seed"], "difficulty": req["difficulty"], "tried": [req["seed"]], "reasons": ["seed rejected"]}))
        return 0
    map_obj = {
        "id": req.get("id", "gen"),
        "name": req.get("name", "Generated"),
        "version": "1.0.0",
        "schemaVersion": 2,
        "difficulty": ["easy", "medium", "hard", "expert", "extreme"][int(req["difficulty"]) - 1],
        "zones": [{"type": "box", "pos": [0, 0, 0], "size": [10, 0.5, 30]}],
        "spawn": [0, 2, -12],
        "goal": {"pos": [0, 1, 12], "size": [4, 3, 4]},
    }
    track = "m3i1:" + base64.b64encode(json.dumps({"steps": 600, "finish": True}).encode()).decode()
    print(json.dumps({
        "ok": True, "seed": req["seed"], "difficulty": req["difficulty"], "tried": [req["seed"]], "reasons": [],
        "map": map_obj, "mapJson": json.dumps(map_obj), "track": track, "steps": 600, "timeSec": 10.0,
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
