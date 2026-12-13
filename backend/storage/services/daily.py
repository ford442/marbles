# Daily course: a server-generated, server-verified map per UTC day.
#
# The seed is HMAC-SHA-256(MARBLES_DAILY_SALT, "marbles-daily/<date>")[:4] (big-endian), the
# same value src/levels/procgen/daily.ts derives, so a deployment can reproduce a past day.
# Without the salt nobody can predict a course before its day starts, and clients never
# generate ranked dailies themselves.
#
# The first request for a day generates the map once (server/generate-course.mjs: seeded
# generator + autopilot validation + a ranked-rules solution track), verifies that solution
# with the ghost verifier exactly like a workshop publish, and stores it as an `approved`
# workshop map that is NOT in the community listing. From then on it is an ordinary
# workshop map (`workshop:<mapId>`): ranked runs, ghosts and its own leaderboard just work.
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import re
import time
import uuid
import weakref
from datetime import date as Date, timedelta
from typing import Any, Dict, Optional

from fastapi import HTTPException

from .. import clock
from ..config import get_settings
from ..io import run_io
from ..models_marbles import DailyCourseResponse, WorkshopMapRecord
from .levels import load_workshop_record
from .marbles import validate_workshop_map_json
from .verifier import VerifierUnavailable, _kill, _parse_stdout, _tail, verify_run
from .workshop import _write_record_sync, share_url
import asyncio.subprocess as _subprocess

logger = logging.getLogger(__name__)

DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
MARBLE_ID = "classic_red"
# Difficulty by weekday (Mon=0): gentle early in the week, hardest on Sunday (daily.ts).
WEEKDAY_DIFFICULTY = (2, 2, 3, 3, 4, 4, 5)
DIFFICULTY_NAMES = ("easy", "medium", "hard", "expert", "extreme")
# Earlier days stay reachable (a missed day can still be played) for this long.
BACKFILL_DAYS = 30
# After a failed generation, don't start another for this date for a while.
RETRY_AFTER_S = 60


def daily_message(day: str) -> bytes:
    if not DATE_RE.match(day):
        raise ValueError(f"daily date must be YYYY-MM-DD, got {day!r}")
    return f"marbles-daily/{day}".encode("utf-8")


def daily_seed(day: str, salt: str) -> int:
    """The day's 32-bit seed (matches dailySeed() in src/levels/procgen/daily.ts)."""
    return int.from_bytes(hmac.new(salt.encode("utf-8"), daily_message(day), hashlib.sha256).digest()[:4], "big")


def daily_difficulty(day: str) -> int:
    y, m, d = (int(x) for x in DATE_RE.match(day).groups())  # type: ignore[union-attr]
    return WEEKDAY_DIFFICULTY[Date(y, m, d).weekday()]


def daily_map_id(day: str, salt: str) -> str:
    """The workshop map id (a UUID derived from the salt, so future days' ids can't be guessed)."""
    mac = hmac.new(salt.encode("utf-8"), b"marbles-daily-id/" + daily_message(day)[len(b"marbles-daily/"):], hashlib.sha256).digest()
    return str(uuid.UUID(bytes=mac[:16], version=4))


def daily_level_name(day: str) -> str:
    return f"Daily Course {day}"


def _parse_day(day: Optional[str]) -> str:
    today = clock.utcnow().date()
    if day is None:
        return today.isoformat()
    m = DATE_RE.match(day)
    try:
        requested = Date(*(int(x) for x in m.groups())) if m else None  # type: ignore[union-attr]
    except ValueError:
        requested = None
    if requested is None:
        raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")
    if requested > today:
        raise HTTPException(status_code=404, detail="That day's course isn't available yet")
    if requested < today - timedelta(days=BACKFILL_DAYS):
        raise HTTPException(status_code=404, detail="That day's course is no longer available")
    return requested.isoformat()


_locks: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, Dict[str, asyncio.Lock]]" = weakref.WeakKeyDictionary()
_failed_until: Dict[str, float] = {}


def _lock_for(day: str) -> asyncio.Lock:
    per_loop = _locks.setdefault(asyncio.get_running_loop(), {})
    return per_loop.setdefault(day, asyncio.Lock())


async def run_generator(request: Dict[str, Any]) -> Dict[str, Any]:
    """Run server/generate-course.mjs: one JSON request on stdin, one JSON response on stdout."""
    settings = get_settings()
    payload = json.dumps(request, separators=(",", ":")).encode("utf-8")
    try:
        proc = await asyncio.create_subprocess_exec(
            *settings.generator_cmd,
            stdin=_subprocess.PIPE, stdout=_subprocess.PIPE, stderr=_subprocess.PIPE,
            cwd=str(settings.assets_dir.parent), start_new_session=True,
        )
    except OSError as exc:
        raise VerifierUnavailable(f"could not start generator: {exc}") from exc
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(payload), timeout=settings.generator_timeout_s)
    except asyncio.TimeoutError as exc:
        _kill(proc)
        await proc.wait()
        raise VerifierUnavailable(f"generator timed out after {settings.generator_timeout_s:g}s") from exc
    except BaseException:
        _kill(proc)
        raise
    if proc.returncode != 0:
        raise VerifierUnavailable(f"generator exited with status {proc.returncode}: {_tail(stderr)}")
    try:
        data = _parse_stdout(stdout)
    except ValueError as exc:
        raise VerifierUnavailable("generator wrote unparsable output") from exc
    if not isinstance(data, dict):
        raise VerifierUnavailable("generator output is not a JSON object")
    return data


def _response(record: WorkshopMapRecord, day: str, api_base_url: str) -> DailyCourseResponse:
    try:
        difficulty = json.loads(record.mapJson).get("difficulty") or DIFFICULTY_NAMES[daily_difficulty(day) - 1]
    except (ValueError, AttributeError):
        difficulty = DIFFICULTY_NAMES[daily_difficulty(day) - 1]
    return DailyCourseResponse(
        date=day,
        mapId=record.id,
        levelId=record.level_id,
        title=record.title,
        difficulty=str(difficulty),
        mapHash=record.mapHash,
        verifiedTimeSec=record.verifiedTimeSec,
        verifiedSteps=record.verifiedSteps,
        shareUrl=share_url(api_base_url, record.id),
    )


def _unavailable(day: str, reason: str) -> HTTPException:
    _failed_until[day] = time.monotonic() + RETRY_AFTER_S
    logger.warning("Daily course %s could not be generated: %s", day, reason)
    return HTTPException(
        status_code=503,
        detail="Today's course could not be generated yet. Try again shortly.",
        headers={"Retry-After": str(RETRY_AFTER_S)},
    )


async def get_daily(day: Optional[str], api_base_url: str) -> DailyCourseResponse:
    """The (generated-once) daily course for `day` (default: today, UTC)."""
    settings = get_settings()
    if not settings.daily_salt:
        raise HTTPException(status_code=503, detail="Daily courses are not configured on this server")
    day = _parse_day(day)
    salt = settings.daily_salt
    map_id = daily_map_id(day, salt)

    record = await load_workshop_record(map_id)
    if record is not None:
        return _response(record, day, api_base_url)

    async with _lock_for(day):
        # Another request may have generated it while this one waited.
        record = await load_workshop_record(map_id)
        if record is not None:
            return _response(record, day, api_base_url)
        if _failed_until.get(day, 0) > time.monotonic():
            raise HTTPException(
                status_code=503,
                detail="Today's course could not be generated yet. Try again shortly.",
                headers={"Retry-After": str(RETRY_AFTER_S)},
            )

        difficulty = daily_difficulty(day)
        try:
            generated = await run_generator({
                "seed": daily_seed(day, salt),
                "difficulty": difficulty,
                "id": f"daily_{day.replace('-', '')}",
                "name": daily_level_name(day),
                "marbleId": MARBLE_ID,
            })
        except VerifierUnavailable as exc:
            raise _unavailable(day, str(exc)) from exc
        if not generated.get("ok") or not isinstance(generated.get("mapJson"), str) or not isinstance(generated.get("track"), str):
            raise _unavailable(day, f"generator rejected every seed: {generated.get('reasons')}")

        data = validate_workshop_map_json(generated["mapJson"])
        level_id = f"workshop:{map_id}"
        try:
            result = await verify_run(data, level_id, MARBLE_ID, generated["track"], generated.get("steps"))
        except VerifierUnavailable as exc:
            raise _unavailable(day, f"verifier unavailable: {exc}") from exc
        if not result.accepted:
            raise _unavailable(day, f"verifier rejected the generated solution: {result.reason}")

        now = clock.utcnow()
        record = WorkshopMapRecord(
            id=map_id,
            status="approved",
            title=daily_level_name(day),
            description=f"The generated course of {day} (UTC). Same course for everyone; its own leaderboard.",
            tags=["daily"],
            name=data.get("name") or daily_level_name(day),
            mapJson=generated["mapJson"],
            mapHash=result.mapHash,
            authorKey="system:daily",
            authorName="Daily Course",
            publishedAt=now,
            updatedAt=now,
            verifiedTimeSec=result.timeSec,
            verifiedSteps=result.steps,
            solutionRunId="daily",
            verifierVersion=result.verifierVersion,
        )
        # Stored, but not added to the community listing or the moderation queue.
        await run_io(_write_record_sync, record)
        _failed_until.pop(day, None)
        return _response(record, day, api_base_url)
