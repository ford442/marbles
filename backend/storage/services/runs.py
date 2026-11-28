# Verified runs, leaderboards and server-generated ghosts.
#
# A run is the input track (m3i1:) a player recorded. The server replays it in
# the headless verifier; only verified runs reach a leaderboard, and their
# ghost is the position replay the verifier generated (never a client upload).
from __future__ import annotations

import asyncio
import logging
import uuid
from typing import List, Optional, Tuple

from fastapi import HTTPException
from pydantic import ValidationError

from .. import clock
from ..auth import UUID_RE, player_key
from ..config import get_settings
from ..io import INDEX_LOCK, run_io
from ..models_marbles import (
    BoardRow,
    GhostRecord,
    GhostResponse,
    LeaderboardEntry,
    LeaderboardRecord,
    LeaderboardResponse,
    PendingRunMarker,
    ReverifyResponse,
    ReverifyResult,
    RunLedger,
    RunRecord,
    RunStatusResponse,
    RunSubmitPayload,
    RunSubmitResponse,
    VerifierResponse,
)
from ..stores import get_storage
from . import keys
from .levels import PLAYABLE_WORKSHOP_STATUSES, is_workshop_level, load_workshop_record, require_known_marble, resolve_level, workshop_map_id
from .marbles import clean_display_name, parse_replay_header, validate_input_track
from .verifier import VerifierUnavailable, verify_run

logger = logging.getLogger(__name__)

# Reasons produced by the API itself (the verifier's own reasons pass through).
REASON_VERIFIER_UNAVAILABLE = "verifier-unavailable"
REASON_MAP_HASH_MISMATCH = "map-hash-mismatch"
REASON_LEVEL_UNAVAILABLE = "level-unavailable"
REASON_DID_NOT_FINISH = "did-not-finish"

# The m3g1 format caps a ghost at 65535 frames (~1.75 MB base64); verifier
# ghosts are trusted output, so MARBLES_GHOST_MAX_BYTES (client uploads) does
# not apply to them.
VERIFIED_GHOST_MAX_BYTES = 2 * 1024 * 1024

_inflight: set = set()


# --- storage helpers (blocking; call through run_io) --------------------------

def _load_run_sync(run_id: str) -> Optional[RunRecord]:
    data = get_storage().read_json(keys.run_key(run_id))
    return RunRecord.model_validate(data) if isinstance(data, dict) else None


def _write_run_sync(record: RunRecord, clear_pending: bool = False) -> None:
    store = get_storage()
    store.write_json(keys.run_key(record.runId), record.model_dump(mode="json"))
    if record.status == "pending":
        marker = PendingRunMarker(runId=record.runId, levelId=record.levelId, submittedAt=record.submittedAt)
        store.write_json(keys.pending_run_key(record.runId), marker.model_dump(mode="json"))
    elif clear_pending:
        store.delete(keys.pending_run_key(record.runId))


def _load_board_sync(level_id: str) -> Optional[LeaderboardRecord]:
    data = get_storage().read_json(keys.board_key(level_id))
    return LeaderboardRecord.model_validate(data) if isinstance(data, dict) else None


def load_ledger_sync(level_id: str) -> Optional[RunLedger]:
    data = get_storage().read_json(keys.ledger_key(level_id))
    return RunLedger.model_validate(data) if isinstance(data, dict) else None


def _store_ghost_sync(record: RunRecord, blob: Optional[str]) -> Optional[str]:
    if not blob:
        return None
    blob = blob.strip()
    try:
        header_level = parse_replay_header(blob, max_bytes=VERIFIED_GHOST_MAX_BYTES)
    except HTTPException as exc:
        logger.warning("Verifier ghost for run %s rejected: %s", record.runId, exc.detail)
        return None
    if header_level != record.levelId:
        logger.warning("Verifier ghost for run %s has level %r, expected %r", record.runId, header_level, record.levelId)
        return None
    ghost_id = str(uuid.uuid4())
    meta = GhostRecord(
        ghostId=ghost_id,
        runId=record.runId,
        levelId=record.levelId,
        playerKey=record.playerKey,
        displayName=record.displayName,
        marbleId=record.marbleId,
        timeSec=record.timeSec or 0.0,
        steps=record.steps or 0,
        mapHash=record.verifiedMapHash or record.mapHash,
        verifierVersion=record.verifierVersion,
        createdAt=clock.utcnow(),
    )
    store = get_storage()
    store.write_text(keys.ghost_blob_key(ghost_id), blob)
    store.write_json(keys.ghost_meta_key(ghost_id), meta.model_dump(mode="json"))
    return ghost_id


def _update_boards_sync(level_id: str, row: BoardRow) -> Tuple[Optional[int], bool]:
    """Append to the run ledger and keep the best run per player on the board.

    Read-modify-write: callers hold INDEX_LOCK.
    """
    store = get_storage()
    now = clock.utcnow()

    ledger = load_ledger_sync(level_id) or RunLedger(levelId=level_id, updatedAt=now)
    if all(r.runId != row.runId for r in ledger.runs):
        ledger.runs.append(row)
        ledger.updatedAt = now
        store.write_json(keys.ledger_key(level_id), ledger.model_dump(mode="json"))

    board = _load_board_sync(level_id) or LeaderboardRecord(levelId=level_id, updatedAt=now)
    current = next((e for e in board.entries if e.playerKey == row.playerKey), None)
    personal_best = current is None or row.sort_key() < current.sort_key()
    if personal_best:
        board.entries = [e for e in board.entries if e.playerKey != row.playerKey] + [row]
        board.entries.sort(key=BoardRow.sort_key)
        board.updatedAt = now
        store.write_json(keys.board_key(level_id), board.model_dump(mode="json"))

    rank = next((i + 1 for i, e in enumerate(board.entries) if e.runId == row.runId), None)
    return rank, personal_best


# --- verdicts --------------------------------------------------------------------

def new_run_record(token: str, level_id: str, marble_id: str, inputs: str, claimed_steps: int,
                   map_hash: str, display_name: Optional[str], source: str = "submit") -> RunRecord:
    pkey = player_key(token)
    return RunRecord(
        runId=str(uuid.uuid4()),
        levelId=level_id,
        playerKey=pkey,
        displayName=clean_display_name(display_name, pkey),
        marbleId=marble_id,
        mapHash=map_hash,
        inputs=inputs,
        claimedSteps=claimed_steps,
        status="pending",
        source=source,
        submittedAt=clock.utcnow(),
    )


def _world_hash(value) -> Optional[List[int]]:
    if isinstance(value, list) and all(isinstance(v, int) and not isinstance(v, bool) for v in value):
        return list(value)
    return None


def _response(record: RunRecord, rank: Optional[int] = None, personal_best: bool = False) -> RunSubmitResponse:
    return RunSubmitResponse(
        runId=record.runId,
        status=record.status,
        timeSec=record.timeSec,
        steps=record.steps,
        rank=rank,
        reason=record.reason,
        ghostId=record.ghostId,
        personalBest=personal_best,
    )


async def store_pending(record: RunRecord, error: VerifierUnavailable) -> RunSubmitResponse:
    record.status = "pending"
    record.reason = REASON_VERIFIER_UNAVAILABLE
    record.attempts += 1
    record.lastError = str(error)[:500]
    await run_io(_write_run_sync, record)
    return _response(record)


async def apply_verdict(record: RunRecord, result: VerifierResponse, clear_pending: bool = False) -> RunSubmitResponse:
    """Record the verifier's verdict; verified runs get a ghost and a board slot."""
    record.attempts += 1
    record.verifiedAt = clock.utcnow()
    record.verifierVersion = result.verifierVersion
    record.verifiedMapHash = result.mapHash
    record.worldHash = _world_hash(result.worldHash)
    record.steps = result.steps
    record.timeSec = result.timeSec
    record.lastError = None
    if result.mapHash != record.mapHash:
        record.status, record.reason = "rejected", REASON_MAP_HASH_MISMATCH
    elif result.accepted:
        record.status, record.reason = "verified", None
    else:
        record.status, record.reason = "rejected", result.reason or REASON_DID_NOT_FINISH

    if record.status == "verified":
        record.ghostId = await run_io(_store_ghost_sync, record, result.ghost)
    await run_io(_write_run_sync, record, clear_pending)

    rank, personal_best = None, False
    if record.status == "verified":
        row = BoardRow(
            runId=record.runId,
            ghostId=record.ghostId,
            playerKey=record.playerKey,
            displayName=record.displayName,
            timeSec=record.timeSec,
            steps=record.steps,
            marbleId=record.marbleId,
            submittedAt=record.submittedAt,
        )
        async with INDEX_LOCK:
            rank, personal_best = await run_io(_update_boards_sync, record.levelId, row)
    return _response(record, rank, personal_best)


async def submit_run(token: str, payload: RunSubmitPayload) -> Tuple[RunSubmitResponse, int]:
    """POST /runs. Returns (response, HTTP status): 200 verified/rejected, 202 pending."""
    validate_input_track(payload.inputs)
    require_known_marble(payload.marbleId)
    level = await resolve_level(payload.levelId)
    if not level.header.has_finish:
        raise HTTPException(status_code=400, detail="Level has no finish; runs cannot be ranked")

    record = new_run_record(
        token, level.level_id, payload.marbleId, payload.inputs, payload.claimedSteps,
        payload.mapHash, payload.displayName,
    )
    try:
        result = await verify_run(level.map, level.level_id, payload.marbleId, payload.inputs, payload.claimedSteps)
    except VerifierUnavailable as exc:
        return await store_pending(record, exc), 202

    if result.mapHash != payload.mapHash:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "Map version mismatch: this level changed on the server; reload it and race again",
                "reason": REASON_MAP_HASH_MISMATCH,
                "mapHash": result.mapHash,
            },
        )
    return await apply_verdict(record, result), 200


async def get_run_status(token: str, run_id: str) -> RunStatusResponse:
    """The submitting device's view of one of its runs (e.g. to poll a pending run)."""
    run_id = run_id.strip().lower()
    record = await run_io(_load_run_sync, run_id) if UUID_RE.match(run_id) else None
    if record is None or record.playerKey != player_key(token):
        raise HTTPException(status_code=404, detail="Run not found")
    rank = None
    if record.status == "verified":
        board = await run_io(_load_board_sync, record.levelId)
        if board:
            rank = next((i + 1 for i, e in enumerate(board.entries) if e.runId == record.runId), None)
    base = _response(record, rank, personal_best=rank is not None)
    return RunStatusResponse(**base.model_dump(), levelId=record.levelId, submittedAt=record.submittedAt)


# --- re-verification ------------------------------------------------------------

async def _reverify_one(run_id: str) -> Optional[ReverifyResult]:
    if run_id in _inflight:
        return None
    _inflight.add(run_id)
    try:
        record = await run_io(_load_run_sync, run_id)
        if record is None or record.status != "pending":
            await run_io(get_storage().delete, keys.pending_run_key(run_id))
            return ReverifyResult(runId=run_id, status=record.status, reason=record.reason) if record else None
        try:
            level = await resolve_level(record.levelId)
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            record.status, record.reason = "rejected", REASON_LEVEL_UNAVAILABLE
            await run_io(_write_run_sync, record, True)
            return ReverifyResult(runId=run_id, status=record.status, reason=record.reason)
        try:
            result = await verify_run(level.map, record.levelId, record.marbleId, record.inputs, record.claimedSteps)
        except VerifierUnavailable as exc:
            resp = await store_pending(record, exc)
            return ReverifyResult(runId=run_id, status=resp.status, reason=resp.reason)
        resp = await apply_verdict(record, result, clear_pending=True)
        return ReverifyResult(runId=run_id, status=resp.status, reason=resp.reason)
    finally:
        _inflight.discard(run_id)


async def reverify_pending(limit: int = 20, run_ids: Optional[List[str]] = None) -> ReverifyResponse:
    """Re-run the verifier on pending runs, `verifier_concurrency` at a time.

    Stops early when a whole wave is still unavailable (verifier down), so a
    dead verifier costs one timeout per wave instead of one per run.
    """
    store = get_storage()
    pending_ids = [keys.id_from_key(k, keys.RUN_PENDING_PREFIX) for k in await run_io(store.list_keys, keys.RUN_PENDING_PREFIX)]
    if run_ids is not None:
        wanted = set(run_ids)
        pending_ids = [rid for rid in pending_ids if rid in wanted]
    batch = pending_ids[:limit]

    wave = max(1, get_settings().verifier_concurrency)
    results: List[ReverifyResult] = []
    stopped_early = False
    for start in range(0, len(batch), wave):
        outcomes = await asyncio.gather(*(_reverify_one(rid) for rid in batch[start:start + wave]))
        done = [o for o in outcomes if o is not None]
        results.extend(done)
        if done and all(o.reason == REASON_VERIFIER_UNAVAILABLE for o in done):
            stopped_early = start + wave < len(batch)
            break

    remaining = len(await run_io(store.list_keys, keys.RUN_PENDING_PREFIX))
    return ReverifyResponse(
        processed=len(results),
        verified=sum(1 for r in results if r.status == "verified"),
        rejected=sum(1 for r in results if r.status == "rejected"),
        pending=sum(1 for r in results if r.status == "pending"),
        remaining=remaining,
        stoppedEarly=stopped_early,
        results=results,
    )


# --- reads ----------------------------------------------------------------------

async def _require_listed_level(level_id: str) -> None:
    """Boards and ghosts of rejected/removed workshop maps are gone too."""
    if is_workshop_level(level_id):
        record = await load_workshop_record(workshop_map_id(level_id))
        if record is None or record.status not in PLAYABLE_WORKSHOP_STATUSES:
            raise HTTPException(status_code=404, detail="Workshop level not found")


async def get_leaderboard(level_id: str, limit: int = 10) -> LeaderboardResponse:
    await _require_listed_level(level_id)
    board = await run_io(_load_board_sync, level_id)
    rows = board.entries if board else []
    entries = [
        LeaderboardEntry(rank=i + 1, **row.model_dump())
        for i, row in enumerate(rows[:limit])
    ]
    return LeaderboardResponse(levelId=level_id, total=len(rows), entries=entries)


async def get_ghost(ghost_id: str) -> GhostResponse:
    if not UUID_RE.match(ghost_id):
        raise HTTPException(status_code=404, detail="Ghost not found")
    ghost_id = ghost_id.lower()

    def _read():
        store = get_storage()
        data = store.read_json(keys.ghost_meta_key(ghost_id))
        if not isinstance(data, dict):
            return None, None
        try:
            # Legacy client-uploaded ghosts (no runId) fail here: they are unverified.
            meta = GhostRecord.model_validate(data)
        except ValidationError:
            return None, None
        return meta, store.read_text(keys.ghost_blob_key(ghost_id))

    meta, blob = await run_io(_read)
    if meta is None or blob is None:
        raise HTTPException(status_code=404, detail="Ghost not found")
    await _require_listed_level(meta.levelId)
    return GhostResponse(
        ghostId=meta.ghostId,
        runId=meta.runId,
        levelId=meta.levelId,
        timeSec=meta.timeSec,
        steps=meta.steps,
        marbleId=meta.marbleId,
        displayName=meta.displayName,
        blob=blob,
    )
