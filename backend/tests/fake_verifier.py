#!/usr/bin/env python3
"""Stand-in for server/ghost-verifier.mjs in the backend tests.

Speaks the same protocol: one JSON request on stdin, one JSON response on
stdout, exit 0 for a verdict. Behaviour:

- The input track `m3i1:<base64>` may decode to JSON {"steps": N, "finish": bool};
  that is what the "replay" does. Otherwise the replay takes
  FAKE_VERIFIER_STEPS steps (default 600) and finishes unless
  FAKE_VERIFIER_FINISH=0.
- ok only when the replay finished AND claimedSteps (if given) equals its steps,
  so with a plain track a run is ok exactly when claimedSteps == FAKE_VERIFIER_STEPS.
- mapHash = sha256 of the canonical map JSON (override: FAKE_VERIFIER_MAP_HASH).
- The ghost is a small valid m3g1: blob whose header carries the request's
  levelId (override: FAKE_VERIFIER_GHOST_LEVEL).

FAKE_VERIFIER_MODE: normal (default) | crash (exit 3) | hang (sleep) |
garbage (non-JSON stdout) | badshape (JSON of the wrong shape) | noghost.
FAKE_VERIFIER_LOG: append each raw request (one per line) to this file.
"""
import base64
import hashlib
import json
import os
import struct
import sys
import time


def canonical_map_hash(map_obj) -> str:
    return hashlib.sha256(json.dumps(map_obj, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def make_ghost(level_id: str, frames: int) -> str:
    level = level_id.encode("utf-8")
    out = bytearray(b"M3G1")
    out.append(1)
    out.append(len(level))
    out += level
    out += struct.pack("<HH", frames, int(frames / 30 * 1000) & 0xFFFF)
    for i in range(frames):
        if i == 0:
            out += struct.pack("<iiihhhh", 0, 400, 0, 0, 0, 0, 32767)
        else:
            out += struct.pack("<iiihhhh", 0, 0, 10, 0, 0, 0, 0)
    return "m3g1:" + base64.b64encode(bytes(out)).decode("ascii")


def decode_track(inputs: str) -> dict:
    try:
        data = json.loads(base64.b64decode(inputs.split(":", 1)[1]))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def main() -> int:
    mode = os.environ.get("FAKE_VERIFIER_MODE", "normal")
    raw = sys.stdin.read()
    log_path = os.environ.get("FAKE_VERIFIER_LOG")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(raw.replace("\n", " ") + "\n")

    if mode == "crash":
        print("fake verifier: simulated crash", file=sys.stderr)
        return 3
    if mode == "hang":
        time.sleep(60)
        return 0
    if mode == "garbage":
        print("this is not json")
        return 0
    if mode == "badshape":
        print(json.dumps({"ok": "yes", "steps": "many"}))
        return 0

    req = json.loads(raw)
    track = decode_track(req["inputs"])
    steps = int(track.get("steps", os.environ.get("FAKE_VERIFIER_STEPS", "600")))
    finished = bool(track.get("finish", os.environ.get("FAKE_VERIFIER_FINISH", "1") == "1"))
    claimed = req.get("claimedSteps")

    reason = None
    if not finished:
        reason = "did-not-finish: marble never entered the goal volume"
    elif claimed is not None and claimed != steps:
        reason = f"claimed-steps-mismatch: claimed {claimed}, replay finished at {steps}"
    ok = reason is None

    level_id = os.environ.get("FAKE_VERIFIER_GHOST_LEVEL") or req.get("levelId") or req["map"].get("id", "")
    ghost = make_ghost(level_id, max(1, min(steps // 20, 40))) if ok and mode != "noghost" else None
    print(json.dumps({
        "ok": ok,
        "reason": reason,
        "finished": finished,
        "steps": steps,
        "timeSec": round(steps / 60, 4),
        "mapHash": os.environ.get("FAKE_VERIFIER_MAP_HASH") or canonical_map_hash(req["map"]),
        "ghost": ghost,
        "verifierVersion": "fake-1",
        "worldHash": [12345, 67890],
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
