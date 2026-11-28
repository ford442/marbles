# Workshop: publish community maps, list/serve them, reports and moderation.
#
# Lifecycle (WorkshopMapRecord.status):
#   publish -> pending   queued for moderation; playable by direct link, not listed
#   approve -> approved  listed in GET /workshop
#   N distinct reports on an approved map -> flagged (re-queued, unlisted, still playable by link)
#   reject  -> rejected  404 for everyone
#   remove  -> removed   404 for everyone
from __future__ import annotations

import base64
import binascii
import json
import uuid
from datetime import datetime
from typing import List, Optional, Tuple

from fastapi import HTTPException
from pydantic import ValidationError

from .. import clock
from ..auth import UUID_RE, player_key
from ..config import get_settings
from ..io import INDEX_LOCK, run_io
from ..models_marbles import (
    MapHeader,
    ModerationActionPayload,
    ModerationActionResponse,
    ModerationEvent,
    ModerationItem,
    ModerationQueueEntry,
    ModerationQueueResponse,
    Report,
    ReportPayload,
    ReportResponse,
    WorkshopIndex,
    WorkshopListItem,
    WorkshopListResponse,
    WorkshopMapRecord,
    WorkshopMapResponse,
    WorkshopPublishPayload,
    WorkshopPublishResponse,
)
from ..stores import get_storage
from . import keys
from .levels import PLAYABLE_WORKSHOP_STATUSES, load_workshop_record_sync, require_known_marble
from .marbles import clean_display_name, clean_text, validate_input_track, validate_workshop_map_json
from .runs import apply_verdict, new_run_record
from .verifier import VerifierUnavailable, verify_run

MODERATION_TARGET = {"approve": "approved", "reject": "rejected", "remove": "removed"}
MODERATION_ALLOWED_FROM = {
    "approve": frozenset({"pending", "flagged", "rejected", "removed"}),
    "reject": frozenset({"pending", "flagged"}),
    "remove": frozenset({"pending", "approved", "flagged", "rejected"}),
}
QUEUE_REPORTS_SHOWN = 20


def _normalize_map_id(map_id: str) -> str:
    map_id = map_id.strip().lower()
    if not UUID_RE.match(map_id):
        raise HTTPException(status_code=404, detail="Workshop level not found")
    return map_id


def share_url(api_base_url: str, map_id: str) -> str:
    base = get_settings().share_base_url
    if base:
        sep = "&" if "?" in base else "?"
        return f"{base}{sep}map=workshop:{map_id}"
    return f"{api_base_url.rstrip('/')}/v1/marbles/workshop/{map_id}"


# --- approved listing index (blocking; callers hold INDEX_LOCK for writes) ----

def _load_index_sync() -> WorkshopIndex:
    data = get_storage().read_json(keys.WORKSHOP_APPROVED_INDEX)
    if isinstance(data, dict):
        return WorkshopIndex.model_validate(data)
    return WorkshopIndex(updatedAt=clock.utcnow())


def _write_index_sync(index: WorkshopIndex) -> None:
    index.updatedAt = clock.utcnow()
    get_storage().write_json(keys.WORKSHOP_APPROVED_INDEX, index.model_dump(mode="json"))


def _index_upsert_sync(record: WorkshopMapRecord) -> None:
    index = _load_index_sync()
    index.items = [i for i in index.items if i.id != record.id] + [WorkshopListItem.from_record(record)]
    _write_index_sync(index)


def _index_remove_sync(map_id: str) -> None:
    index = _load_index_sync()
    kept = [i for i in index.items if i.id != map_id]
    if len(kept) != len(index.items):
        index.items = kept
        _write_index_sync(index)


def _write_record_sync(record: WorkshopMapRecord) -> None:
    get_storage().write_json(keys.workshop_map_key(record.id), record.model_dump(mode="json"))


def _load_queue_item_sync(map_id: str) -> Optional[ModerationItem]:
    data = get_storage().read_json(keys.moderation_key(map_id))
    return ModerationItem.model_validate(data) if isinstance(data, dict) else None


def _write_queue_item_sync(item: ModerationItem) -> None:
    get_storage().write_json(keys.moderation_key(item.mapId), item.model_dump(mode="json"))


def _queue_item_for(record: WorkshopMapRecord, queue: str, now: datetime) -> ModerationItem:
    return ModerationItem(
        mapId=record.id,
        queue=queue,
        title=record.title,
        authorKey=record.authorKey,
        authorName=record.authorName,
        queuedAt=now,
        reportCount=record.reportCount,
        reportReasons=dict(record.reportReasons),
    )


# --- publish ---------------------------------------------------------------------

def _clean_tags(tags: List[str]) -> List[str]:
    seen: List[str] = []
    for tag in tags:
        if tag not in seen:
            seen.append(tag)
    return seen


async def publish_map(token: str, payload: WorkshopPublishPayload, api_base_url: str) -> WorkshopPublishResponse:
    data = validate_workshop_map_json(payload.mapJson)  # 413 / 400 / 422 (map-schema.json)
    try:
        header = MapHeader.model_validate(data)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail={"message": "Map failed validation", "errors": [str(exc)]}) from exc
    if not header.has_finish:
        raise HTTPException(status_code=422, detail={"message": "Workshop maps need a goal", "errors": ["map: no goal/goals"]})

    solution = payload.solution
    validate_input_track(solution.inputs)
    require_known_marble(solution.marbleId)

    map_id = str(uuid.uuid4())
    level_id = f"workshop:{map_id}"
    try:
        result = await verify_run(data, level_id, solution.marbleId, solution.inputs, solution.claimedSteps)
    except VerifierUnavailable as exc:
        raise HTTPException(
            status_code=503,
            detail="Map verifier unavailable; nothing was stored. Try publishing again later.",
            headers={"Retry-After": "60"},
        ) from exc
    if not result.accepted:
        raise HTTPException(
            status_code=422,
            detail={
                "message": "The solution does not finish the map",
                "reason": result.reason or "did-not-finish",
                "finished": result.finished,
                "steps": result.steps,
            },
        )

    now = clock.utcnow()
    pkey = player_key(token)
    run = new_run_record(
        token, level_id, solution.marbleId, solution.inputs, solution.claimedSteps,
        result.mapHash, payload.displayName, source="workshop_publish",
    )
    map_name = clean_text(header.name, 64) or "Untitled Level"
    record = WorkshopMapRecord(
        id=map_id,
        status="pending",
        title=clean_text(payload.title, 64) or map_name,
        description=clean_text(payload.description, 500, multiline=True),
        tags=_clean_tags(payload.tags),
        name=map_name,
        mapJson=payload.mapJson,
        mapHash=result.mapHash,
        authorKey=pkey,
        authorName=clean_display_name(payload.displayName, pkey),
        publishedAt=now,
        updatedAt=now,
        verifiedTimeSec=result.timeSec,
        verifiedSteps=result.steps,
        solutionRunId=run.runId,
        verifierVersion=result.verifierVersion,
    )

    def _store():
        _write_record_sync(record)
        _write_queue_item_sync(_queue_item_for(record, "pending", now))

    await run_io(_store)
    # The verified solution is the author's first ranked run on workshop:<id>.
    await apply_verdict(run, result)

    return WorkshopPublishResponse(
        id=map_id,
        levelId=level_id,
        status=record.status,
        shareUrl=share_url(api_base_url, map_id),
        verifiedTimeSec=result.timeSec,
        verifiedSteps=result.steps,
        mapHash=result.mapHash,
        runId=run.runId,
    )


# --- reads -----------------------------------------------------------------------

async def get_map(map_id: str) -> WorkshopMapResponse:
    map_id = _normalize_map_id(map_id)
    record = await run_io(load_workshop_record_sync, map_id)
    if record is None or record.status not in PLAYABLE_WORKSHOP_STATUSES:
        raise HTTPException(status_code=404, detail="Workshop level not found")
    item = WorkshopListItem.from_record(record)
    return WorkshopMapResponse(**item.model_dump(), status=record.status, mapJson=record.mapJson)


def _list_sort_key(item: WorkshopListItem) -> Tuple[datetime, str]:
    return (item.listedAt or item.publishedAt, item.id)


def _encode_cursor(item: WorkshopListItem) -> str:
    listed, map_id = _list_sort_key(item)
    raw = json.dumps([listed.isoformat(), map_id], separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str) -> Tuple[datetime, str]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        listed, map_id = json.loads(raw)
        when = datetime.fromisoformat(listed)
        if when.tzinfo is None or not isinstance(map_id, str):
            raise ValueError("bad cursor")
        return when, map_id
    except (binascii.Error, ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail="Invalid cursor") from exc


async def list_maps(limit: int = 20, cursor: Optional[str] = None) -> WorkshopListResponse:
    """Approved maps, most recently listed first (sort=recent)."""
    index = await run_io(_load_index_sync)
    items = sorted(index.items, key=_list_sort_key, reverse=True)
    if cursor:
        after = _decode_cursor(cursor)
        items = [i for i in items if _list_sort_key(i) < after]
    page = items[:limit]
    next_cursor = _encode_cursor(page[-1]) if len(items) > limit else None
    return WorkshopListResponse(items=page, nextCursor=next_cursor)


# --- reports -----------------------------------------------------------------------

async def report_map(token: str, map_id: str, payload: ReportPayload) -> ReportResponse:
    map_id = _normalize_map_id(map_id)
    reporter = player_key(token)
    threshold = get_settings().report_flag_threshold

    def _report():
        store = get_storage()
        now = clock.utcnow()
        record = load_workshop_record_sync(map_id)
        if record is None or record.status not in PLAYABLE_WORKSHOP_STATUSES:
            raise HTTPException(status_code=404, detail="Workshop level not found")
        report_key = keys.report_key(map_id, reporter)
        if store.exists(report_key):
            raise HTTPException(status_code=409, detail="You already reported this map")
        report = Report(
            mapId=map_id,
            reporterKey=reporter,
            reason=payload.reason,
            note=clean_text(payload.note, 500, multiline=True) or None,
            createdAt=now,
        )
        store.write_json(report_key, report.model_dump(mode="json"))

        record.reportCount += 1
        record.reportsTotal += 1
        record.reportReasons[payload.reason] = record.reportReasons.get(payload.reason, 0) + 1
        record.updatedAt = now
        item = None
        if record.status == "approved" and record.reportCount >= threshold:
            record.moderation.append(ModerationEvent(
                action="flag", fromStatus="approved", toStatus="flagged", by="reports",
                note=f"{record.reportCount} distinct reports", at=now,
            ))
            record.status = "flagged"
            _index_remove_sync(map_id)
            item = _queue_item_for(record, "flagged", now)
        elif record.status in ("pending", "flagged"):
            item = _load_queue_item_sync(map_id) or _queue_item_for(record, record.status, now)
            item.reportCount = record.reportCount
            item.reportReasons = dict(record.reportReasons)
        if item is not None:
            _write_queue_item_sync(item)
        _write_record_sync(record)

    async with INDEX_LOCK:
        await run_io(_report)
    return ReportResponse(mapId=map_id)


# --- moderation (admin) -------------------------------------------------------------

async def moderation_queue(status: Optional[str] = None) -> ModerationQueueResponse:
    def _read():
        store = get_storage()
        entries = []
        for key in store.list_keys(keys.WORKSHOP_QUEUE_PREFIX):
            data = store.read_json(key)
            if not isinstance(data, dict):
                continue
            item = ModerationItem.model_validate(data)
            if status and item.queue != status:
                continue
            record = load_workshop_record_sync(item.mapId)
            if record is None:
                continue
            raw_reports = (store.read_json(k) for k in store.list_keys(keys.report_prefix(item.mapId)))
            reports = [Report.model_validate(r) for r in raw_reports if isinstance(r, dict)]
            reports.sort(key=lambda r: r.createdAt, reverse=True)
            entries.append(ModerationQueueEntry(
                **item.model_dump(),
                levelId=record.level_id,
                status=record.status,
                publishedAt=record.publishedAt,
                reports=reports[:QUEUE_REPORTS_SHOWN],
            ))
        entries.sort(key=lambda e: (e.queuedAt, e.mapId))
        return entries

    return ModerationQueueResponse(items=await run_io(_read))


async def moderate(map_id: str, payload: ModerationActionPayload) -> ModerationActionResponse:
    map_id = _normalize_map_id(map_id)
    action = payload.action

    def _act():
        record = load_workshop_record_sync(map_id)
        if record is None:
            raise HTTPException(status_code=404, detail="Workshop level not found")
        if record.status not in MODERATION_ALLOWED_FROM[action]:
            raise HTTPException(status_code=409, detail=f"Cannot {action} a map that is {record.status}")
        now = clock.utcnow()
        previous = record.status
        record.status = MODERATION_TARGET[action]
        record.updatedAt = now
        record.moderation.append(ModerationEvent(
            action=action, fromStatus=previous, toStatus=record.status, by="moderator",
            note=clean_text(payload.note, 1000, multiline=True) or None, at=now,
        ))
        if action == "approve":
            record.listedAt = record.listedAt or now
            # The moderator reviewed the open reports; new ones count from zero.
            record.reportCount = 0
            record.reportReasons = {}
        _write_record_sync(record)
        if action == "approve":
            _index_upsert_sync(record)
        else:
            _index_remove_sync(map_id)
        get_storage().delete(keys.moderation_key(map_id))
        return ModerationActionResponse(mapId=map_id, previousStatus=previous, status=record.status, at=now)

    async with INDEX_LOCK:
        return await run_io(_act)
