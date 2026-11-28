# Marbles 3D admin routes: moderation queue, run re-verification, seasons.
# Guarded by `X-Admin-Token` == MARBLES_ADMIN_TOKEN (503 when the env var is unset).
from typing import Literal, Optional

from fastapi import APIRouter, Body, Depends

from ..auth import require_admin
from ..models_marbles import (
    ModerationActionPayload,
    ModerationActionResponse,
    ModerationQueueResponse,
    ReverifyPayload,
    ReverifyResponse,
    Season,
    SeasonUpsertPayload,
)
from ..services import runs as runs_service
from ..services import seasons as seasons_service
from ..services import workshop as workshop_service

router = APIRouter(
    prefix="/v1/marbles/admin",
    tags=["marbles-admin"],
    dependencies=[Depends(require_admin)],
)


@router.get("/moderation", response_model=ModerationQueueResponse)
async def get_moderation_queue(status: Optional[Literal["pending", "flagged"]] = None):
    return await workshop_service.moderation_queue(status)


@router.post("/moderation/{map_id}", response_model=ModerationActionResponse)
async def post_moderation_action(map_id: str, payload: ModerationActionPayload):
    return await workshop_service.moderate(map_id, payload)


@router.post("/runs/reverify", response_model=ReverifyResponse)
async def post_reverify_runs(payload: Optional[ReverifyPayload] = Body(None)):
    payload = payload or ReverifyPayload()
    return await runs_service.reverify_pending(limit=payload.limit, run_ids=payload.runIds)


@router.put("/seasons/{season_id}", response_model=Season)
async def put_season(season_id: str, payload: SeasonUpsertPayload):
    return await seasons_service.upsert_season(season_id, payload)
