# Marbles cloud save + replay / input-track / workshop-map validation helpers
import base64
import binascii
import json
import re
import unicodedata
from datetime import datetime, timezone

from fastapi import HTTPException

from ..config import STORAGE_MAP, get_settings
from .map_validation import map_errors
from ..io import run_io, INDEX_LOCK
from ..models_marbles import CampaignSavePayload
from ..stores import get_storage

REPLAY_PREFIX = "m3g1:"
REPLAY_MAGIC = b"M3G1"
REPLAY_VERSION = 1
INPUT_PREFIX = "m3i1:"
MEDAL_RANK = {"bronze": 1, "silver": 2, "gold": 3, None: 0}


def _progress_path(user_id: str) -> str:
    folder = STORAGE_MAP["marbles_progress"]["folder"]
    return f"{folder}{user_id}.json"


def _medal_rank(medal: str | None) -> int:
    return MEDAL_RANK.get(medal, 0)


def merge_level_progress(local: dict | None, remote: dict | None) -> dict:
    if not local and not remote:
        return {"completed": False}
    if not local:
        return dict(remote)
    if not remote:
        return dict(local)

    merged = dict(local)
    merged["completed"] = bool(local.get("completed") or remote.get("completed"))

    lt = local.get("bestTime")
    rt = remote.get("bestTime")
    if lt is not None and rt is not None:
        merged["bestTime"] = min(lt, rt)
    elif rt is not None:
        merged["bestTime"] = rt

    if _medal_rank(remote.get("medal")) > _medal_rank(local.get("medal")):
        merged["medal"] = remote.get("medal")
    elif local.get("medal") is not None:
        merged["medal"] = local.get("medal")

    for key in ("collectibles", "collectiblesPercent"):
        lv = local.get(key)
        rv = remote.get(key)
        if lv is not None and rv is not None:
            merged[key] = max(lv, rv)
        elif rv is not None:
            merged[key] = rv

    ct = local.get("collectiblesTotal") or remote.get("collectiblesTotal")
    if ct is not None:
        merged["collectiblesTotal"] = ct

    return merged


def merge_campaign_save(
    incoming: CampaignSavePayload,
    existing: dict | None,
) -> dict:
    base = incoming.model_dump(exclude={"revision", "updatedAt"})
    if not existing:
        base["revision"] = 1
        base["updatedAt"] = datetime.now(timezone.utc).isoformat()
        return base

    merged = {
        "version": max(incoming.version, existing.get("version", 1)),
        "freePlay": bool(incoming.freePlay or existing.get("freePlay")),
        "unlockedChapters": sorted(
            set(incoming.unlockedChapters) | set(existing.get("unlockedChapters", []))
        ),
        "unlockedMarbles": sorted(
            set(incoming.unlockedMarbles) | set(existing.get("unlockedMarbles", []))
        ),
        "levels": {},
    }

    all_level_ids = set(incoming.levels.keys()) | set(existing.get("levels", {}).keys())
    for level_id in all_level_ids:
        inc = incoming.levels.get(level_id)
        ex = existing.get("levels", {}).get(level_id)
        inc_dict = inc.model_dump() if inc else None
        merged["levels"][level_id] = merge_level_progress(inc_dict, ex)

    merged["revision"] = max(
        incoming.revision,
        existing.get("revision", 0),
    ) + 1
    merged["updatedAt"] = datetime.now(timezone.utc).isoformat()
    return merged


def parse_replay_header(blob: str, max_bytes: int | None = None) -> str:
    """Check an m3g1: position replay's envelope; return the level id in its header."""
    if not isinstance(blob, str) or not blob.startswith(REPLAY_PREFIX):
        raise HTTPException(status_code=400, detail="Invalid replay prefix")
    cap = get_settings().ghost_max_bytes if max_bytes is None else max_bytes
    if len(blob.encode("utf-8")) > cap:
        raise HTTPException(status_code=413, detail="Replay exceeds size cap")

    b64 = blob[len(REPLAY_PREFIX):]
    try:
        raw = base64.b64decode(b64, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid replay encoding") from exc

    if len(raw) < 8 or raw[:4] != REPLAY_MAGIC:
        raise HTTPException(status_code=400, detail="Invalid replay magic")
    if raw[4] != REPLAY_VERSION:
        raise HTTPException(status_code=400, detail="Unsupported replay version")

    level_id_len = raw[5]
    if len(raw) < 6 + level_id_len:
        raise HTTPException(status_code=400, detail="Truncated replay header")
    try:
        return raw[6:6 + level_id_len].decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=400, detail="Invalid replay level id") from exc


def validate_replay_blob(blob: str, expected_level_id: str) -> None:
    if parse_replay_header(blob) != expected_level_id:
        raise HTTPException(status_code=400, detail="Replay level mismatch")


def validate_input_track(inputs: str) -> None:
    """Cheap checks on an m3i1: input track before any verifier is spawned."""
    cap = get_settings().run_max_bytes
    if len(inputs.encode("utf-8")) > cap:
        raise HTTPException(status_code=413, detail=f"Input track exceeds {cap} bytes")
    if not inputs.startswith(INPUT_PREFIX):
        raise HTTPException(status_code=400, detail=f"Invalid input track prefix (expected {INPUT_PREFIX})")
    b64 = inputs[len(INPUT_PREFIX):]
    if not b64:
        raise HTTPException(status_code=400, detail="Empty input track")
    try:
        base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid input track encoding") from exc


_WS_RE = re.compile(r"\s+")


def clean_text(value: str | None, max_len: int, multiline: bool = False) -> str:
    """Strip control/format characters and trim; keeps newlines when multiline."""
    if not value:
        return ""
    kept = []
    for ch in str(value):
        if multiline and ch == "\n":
            kept.append(ch)
        elif unicodedata.category(ch)[0] != "C":
            kept.append(ch)
        elif ch in "\t\r\n":
            kept.append(" ")
    text = "".join(kept)
    if multiline:
        lines = [_WS_RE.sub(" ", line).strip() for line in text.split("\n")]
        text = "\n".join(lines).strip()
    else:
        text = _WS_RE.sub(" ", text).strip()
    return text[:max_len]


def clean_display_name(value: str | None, player_key: str) -> str:
    return clean_text(value, 32) or f"Player-{player_key[:4].upper()}"


async def get_progress(user_id: str) -> dict | None:
    path = _progress_path(user_id)

    def _read():
        data = get_storage().read_json(path)
        return data if isinstance(data, dict) else None

    return await run_io(_read)


async def put_progress(user_id: str, payload: CampaignSavePayload) -> dict:
    path = _progress_path(user_id)

    async with INDEX_LOCK:
        def _write():
            store = get_storage()
            existing = store.read_json(path)
            if not isinstance(existing, dict):
                existing = None
            merged = merge_campaign_save(payload, existing)
            store.write_json(path, merged)
            return merged

        return await run_io(_write)


def validate_workshop_map_json(map_json: str) -> dict:
    """Validate a community level before persisting it.

    Rejects oversized/garbage payloads, then runs the same map-schema.json
    rule set the editor and CI use (services/map_validation.py).
    """
    if len(map_json.encode("utf-8")) > get_settings().workshop_max_bytes:
        raise HTTPException(status_code=413, detail="Workshop level exceeds size cap")

    try:
        data = json.loads(map_json)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid map JSON") from exc

    if not isinstance(data, dict) or "zones" not in data or "spawn" not in data:
        raise HTTPException(status_code=400, detail="Map JSON missing zones/spawn")

    problems = map_errors(data)
    if problems:
        raise HTTPException(status_code=422, detail={"message": "Map failed validation", "errors": problems[:50]})

    return data
