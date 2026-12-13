# Marbles 3D cloud API routes
import re
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse

from ..auth import require_device_token, verify_user_id
from ..models_marbles import (
    LEVEL_ID_PATTERN,
    CampaignSavePayload,
    DailyCourseResponse,
    GhostResponse,
    LeaderboardResponse,
    ReportPayload,
    ReportResponse,
    RunStatusResponse,
    RunSubmitPayload,
    RunSubmitResponse,
    Season,
    SeasonListResponse,
    SeasonStandingsResponse,
    WorkshopListResponse,
    WorkshopMapResponse,
    WorkshopPublishPayload,
    WorkshopPublishResponse,
)
from ..ratelimit import rate_limited
from ..services import daily as daily_service
from ..services import marbles as marbles_service
from ..services import runs as runs_service
from ..services import seasons as seasons_service
from ..services import workshop as workshop_service

router = APIRouter(prefix="/v1/marbles", tags=["marbles"])

_LEVEL_ID_RE = re.compile(LEVEL_ID_PATTERN)


@router.get("/progress/{user_id}")
async def get_progress(
    user_id: str,
    token: str = Depends(require_device_token),
):
    verify_user_id(user_id, token)
    data = await marbles_service.get_progress(user_id)
    if not data:
        raise HTTPException(status_code=404, detail="Progress not found")
    return data


@router.put("/progress/{user_id}")
async def put_progress(
    user_id: str,
    payload: CampaignSavePayload,
    token: str = Depends(require_device_token),
):
    verify_user_id(user_id, token)
    return await marbles_service.put_progress(user_id, payload)


# --- Verified runs / leaderboards / ghosts ---------------------------------------

@router.post(
    "/runs",
    response_model=RunSubmitResponse,
    responses={202: {"model": RunSubmitResponse, "description": "Verifier unavailable; stored as pending"}},
)
async def post_run(
    payload: RunSubmitPayload,
    response: Response,
    token: str = Depends(rate_limited("run")),
):
    result, status_code = await runs_service.submit_run(token, payload)
    response.status_code = status_code
    return result


@router.get("/runs/{run_id}", response_model=RunStatusResponse)
async def get_run(
    run_id: str,
    token: str = Depends(require_device_token),
):
    return await runs_service.get_run_status(token, run_id)


@router.get("/leaderboards/{level_id}", response_model=LeaderboardResponse)
async def get_leaderboard(
    level_id: str,
    limit: int = Query(10, ge=1, le=50),
    token: str = Depends(require_device_token),
):
    level_id = level_id.strip().lower()
    if not _LEVEL_ID_RE.match(level_id):
        raise HTTPException(status_code=404, detail="Level not found")
    return await runs_service.get_leaderboard(level_id, limit)


@router.post("/ghosts", status_code=410)
async def post_ghost_gone():
    """Legacy client-uploaded position ghosts are unverifiable and no longer accepted."""
    return JSONResponse(
        status_code=410,
        content={
            "detail": "Client-uploaded ghosts are no longer accepted. Submit the run's input track "
                      "to POST /v1/marbles/runs; the server verifies it and generates the ghost.",
            "replacement": "/v1/marbles/runs",
        },
    )


@router.get("/ghosts/{ghost_id}", response_model=GhostResponse)
async def get_ghost(
    ghost_id: str,
    token: str = Depends(require_device_token),
):
    return await runs_service.get_ghost(ghost_id)


# --- Workshop --------------------------------------------------------------------

# --- Daily course (server-generated, served like a workshop map) ------------------

@router.get("/daily", response_model=DailyCourseResponse)
async def get_daily_course(request: Request):
    """Today's (UTC) generated course; generated and verified once, on first request."""
    return await daily_service.get_daily(None, str(request.base_url))


@router.get("/daily/{day}", response_model=DailyCourseResponse)
async def get_daily_course_for(day: str, request: Request):
    """An earlier (or today's) day's course, YYYY-MM-DD; future days are not available."""
    return await daily_service.get_daily(day, str(request.base_url))


@router.post("/workshop", response_model=WorkshopPublishResponse, status_code=201)
async def post_workshop_level(
    payload: WorkshopPublishPayload,
    request: Request,
    token: str = Depends(rate_limited("publish")),
):
    return await workshop_service.publish_map(token, payload, str(request.base_url))


@router.get("/workshop", response_model=WorkshopListResponse)
async def list_workshop_levels(
    sort: Literal["recent"] = "recent",
    limit: int = Query(20, ge=1, le=50),
    cursor: Optional[str] = Query(None, max_length=512),
    token: str = Depends(require_device_token),
):
    return await workshop_service.list_maps(limit=limit, cursor=cursor)


@router.get("/workshop/{map_id}", response_model=WorkshopMapResponse)
async def get_workshop_level(
    map_id: str,
    token: str = Depends(require_device_token),
):
    return await workshop_service.get_map(map_id)


@router.post("/workshop/{map_id}/report", response_model=ReportResponse, status_code=201)
async def report_workshop_level(
    map_id: str,
    payload: ReportPayload,
    token: str = Depends(rate_limited("report")),
):
    return await workshop_service.report_map(token, map_id, payload)


# --- Seasons ---------------------------------------------------------------------

@router.get("/seasons", response_model=SeasonListResponse)
async def list_seasons(token: str = Depends(require_device_token)):
    return await seasons_service.list_seasons()


@router.get("/seasons/current", response_model=Season)
async def get_current_season(token: str = Depends(require_device_token)):
    return await seasons_service.current_season()


@router.get("/seasons/{season_id}/standings", response_model=SeasonStandingsResponse)
async def get_season_standings(
    season_id: str,
    limit: int = Query(100, ge=1, le=500),
    token: str = Depends(require_device_token),
):
    return await seasons_service.season_standings(season_id, limit)
