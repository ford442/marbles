# Seasons: a time window + playlist of levels, ranked on verified runs.
from __future__ import annotations

import re
from typing import Dict, List

from fastapi import HTTPException

from .. import clock
from ..io import INDEX_LOCK, run_io
from ..models_marbles import (
    SEASON_ID_PATTERN,
    BoardRow,
    Season,
    SeasonListResponse,
    SeasonRecord,
    SeasonStandingsResponse,
    SeasonUpsertPayload,
    StandingEntry,
    StandingLevel,
)
from ..stores import get_storage
from . import keys
from .levels import level_exists
from .marbles import clean_text
from .runs import load_ledger_sync

_SEASON_ID_RE = re.compile(SEASON_ID_PATTERN)


def _load_season_sync(season_id: str):
    data = get_storage().read_json(keys.season_key(season_id))
    return SeasonRecord.model_validate(data) if isinstance(data, dict) else None


def _load_all_sync() -> List[SeasonRecord]:
    store = get_storage()
    records = []
    for key in store.list_keys(keys.SEASON_PREFIX):
        data = store.read_json(key)
        if isinstance(data, dict):
            records.append(SeasonRecord.model_validate(data))
    return records


async def _require_season(season_id: str) -> SeasonRecord:
    record = await run_io(_load_season_sync, season_id) if _SEASON_ID_RE.match(season_id) else None
    if record is None:
        raise HTTPException(status_code=404, detail="Season not found")
    return record


async def upsert_season(season_id: str, payload: SeasonUpsertPayload) -> Season:
    if not _SEASON_ID_RE.match(season_id):
        raise HTTPException(status_code=422, detail=f"Season id must match {SEASON_ID_PATTERN}")
    unknown = [lid for lid in payload.levelIds if not await level_exists(lid)]
    if unknown:
        raise HTTPException(status_code=422, detail={"message": "Unknown levels in playlist", "levelIds": unknown})

    def _write():
        now = clock.utcnow()
        existing = _load_season_sync(season_id)
        record = SeasonRecord(
            id=season_id,
            name=clean_text(payload.name, 64) or season_id,
            startsAt=payload.startsAt,
            endsAt=payload.endsAt,
            levelIds=list(payload.levelIds),
            createdAt=existing.createdAt if existing else now,
            updatedAt=now,
        )
        get_storage().write_json(keys.season_key(season_id), record.model_dump(mode="json"))
        return record

    async with INDEX_LOCK:
        record = await run_io(_write)
    return Season.from_record(record, clock.utcnow())


async def list_seasons() -> SeasonListResponse:
    now = clock.utcnow()
    records = await run_io(_load_all_sync)
    records.sort(key=lambda r: (r.startsAt, r.id), reverse=True)
    return SeasonListResponse(seasons=[Season.from_record(r, now) for r in records])


async def current_season() -> Season:
    """The active season (latest start wins if windows overlap); 404 when none."""
    now = clock.utcnow()
    active = [r for r in await run_io(_load_all_sync) if r.status_at(now) == "active"]
    if not active:
        raise HTTPException(status_code=404, detail="No active season")
    active.sort(key=lambda r: (r.startsAt, r.id), reverse=True)
    return Season.from_record(active[0], now)


async def season_standings(season_id: str, limit: int = 100) -> SeasonStandingsResponse:
    """Per player: best verified run per playlist level submitted inside
    [startsAt, endsAt); ranked by levels finished desc, then total steps asc,
    then whoever completed their set first."""
    record = await _require_season(season_id)

    def _collect() -> Dict[str, Dict[str, BoardRow]]:
        per_player: Dict[str, Dict[str, BoardRow]] = {}
        for level_id in record.levelIds:
            ledger = load_ledger_sync(level_id)
            if ledger is None:
                continue
            best: Dict[str, BoardRow] = {}
            for row in ledger.runs:
                if not (record.startsAt <= row.submittedAt < record.endsAt):
                    continue
                current = best.get(row.playerKey)
                if current is None or row.sort_key() < current.sort_key():
                    best[row.playerKey] = row
            for pkey, row in best.items():
                per_player.setdefault(pkey, {})[level_id] = row
        return per_player

    per_player = await run_io(_collect)
    ranked = []
    for pkey, by_level in per_player.items():
        rows = [by_level[lid] for lid in record.levelIds if lid in by_level]
        latest = max(rows, key=lambda r: r.submittedAt)
        ranked.append((
            (-len(rows), sum(r.steps for r in rows), latest.submittedAt, pkey),
            StandingEntry(
                rank=0,
                playerKey=pkey,
                displayName=latest.displayName,
                levelsFinished=len(rows),
                totalSteps=sum(r.steps for r in rows),
                totalTimeSec=round(sum(r.timeSec for r in rows), 3),
                levels=[
                    StandingLevel(levelId=lid, runId=r.runId, ghostId=r.ghostId, steps=r.steps,
                                  timeSec=r.timeSec, marbleId=r.marbleId, submittedAt=r.submittedAt)
                    for lid, r in ((lid, by_level[lid]) for lid in record.levelIds if lid in by_level)
                ],
            ),
        ))
    ranked.sort(key=lambda pair: pair[0])
    entries = []
    for i, (_, entry) in enumerate(ranked[:limit]):
        entry.rank = i + 1
        entries.append(entry)
    return SeasonStandingsResponse(
        season=Season.from_record(record, clock.utcnow()),
        levelCount=len(record.levelIds),
        total=len(ranked),
        entries=entries,
    )
