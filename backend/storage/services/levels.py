# Level resolution: manifest levels (assets/manifest.json) and workshop maps.
from __future__ import annotations

import copy
import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, FrozenSet, Optional

from fastapi import HTTPException
from pydantic import ValidationError

from ..config import get_settings
from ..io import run_io
from ..models_marbles import WORKSHOP_LEVEL_PREFIX, MapHeader, WorkshopMapRecord
from ..stores import get_storage
from . import keys

# Workshop statuses whose map is playable (by direct link).
PLAYABLE_WORKSHOP_STATUSES = frozenset({"pending", "approved", "flagged"})


@dataclass(frozen=True)
class ResolvedLevel:
    level_id: str
    kind: str  # "manifest" | "workshop"
    map: Dict[str, Any]
    header: MapHeader
    workshop: Optional[WorkshopMapRecord] = None


@lru_cache(maxsize=4)
def _manifest(assets_dir: str) -> Dict[str, Any]:
    return json.loads((Path(assets_dir) / "manifest.json").read_text(encoding="utf-8"))


@lru_cache(maxsize=256)
def _manifest_map(assets_dir: str, level_id: str) -> Optional[Dict[str, Any]]:
    entry = (_manifest(assets_dir).get("maps") or {}).get(level_id)
    if not isinstance(entry, dict) or not isinstance(entry.get("file"), str):
        return None
    root = Path(assets_dir).resolve()
    path = (root / entry["file"]).resolve()
    if root not in path.parents or not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    return data if isinstance(data, dict) else None


def clear_caches() -> None:
    _manifest.cache_clear()
    _manifest_map.cache_clear()


def manifest_level_ids() -> FrozenSet[str]:
    return frozenset((_manifest(str(get_settings().assets_dir)).get("maps") or {}).keys())


def known_marble_ids() -> FrozenSet[str]:
    return frozenset((_manifest(str(get_settings().assets_dir)).get("marbles") or {}).keys())


def require_known_marble(marble_id: str) -> None:
    if marble_id not in known_marble_ids():
        raise HTTPException(status_code=400, detail=f"Unknown marble {marble_id!r}")


def is_workshop_level(level_id: str) -> bool:
    return level_id.startswith(WORKSHOP_LEVEL_PREFIX)


def workshop_map_id(level_id: str) -> str:
    return level_id[len(WORKSHOP_LEVEL_PREFIX):]


def load_workshop_record_sync(map_id: str) -> Optional[WorkshopMapRecord]:
    data = get_storage().read_json(keys.workshop_map_key(map_id))
    if not isinstance(data, dict):
        return None
    return WorkshopMapRecord.model_validate(data)


async def load_workshop_record(map_id: str) -> Optional[WorkshopMapRecord]:
    return await run_io(load_workshop_record_sync, map_id)


def _header(level_id: str, data: Dict[str, Any]) -> MapHeader:
    try:
        return MapHeader.model_validate(data)
    except ValidationError as exc:
        raise HTTPException(status_code=500, detail=f"Map for {level_id} is malformed") from exc


async def resolve_level(level_id: str) -> ResolvedLevel:
    """Map for a levelId (`tutorial` or `workshop:<uuid>`); 404 when unknown.

    Workshop maps resolve while pending/approved/flagged (playable by link);
    rejected/removed maps are gone for everyone.
    """
    if is_workshop_level(level_id):
        record = await load_workshop_record(workshop_map_id(level_id))
        if record is None or record.status not in PLAYABLE_WORKSHOP_STATUSES:
            raise HTTPException(status_code=404, detail="Workshop level not found")
        try:
            data = json.loads(record.mapJson)
        except ValueError as exc:
            raise HTTPException(status_code=500, detail="Stored workshop map is not JSON") from exc
        return ResolvedLevel(level_id, "workshop", data, _header(level_id, data), record)

    data = _manifest_map(str(get_settings().assets_dir), level_id)
    if data is None:
        raise HTTPException(status_code=404, detail="Level not found")
    data = copy.deepcopy(data)
    return ResolvedLevel(level_id, "manifest", data, _header(level_id, data))


async def level_exists(level_id: str) -> bool:
    try:
        await resolve_level(level_id)
    except HTTPException as exc:
        if exc.status_code == 404:
            return False
        raise
    return True
