# Pydantic models for Marbles 3D cloud API
#
# Three groups:
# - API payloads / responses (what clients send and receive)
# - Stored records (written with model_dump(mode="json"), read with model_validate)
# - MapHeader: the few map fields the server reads. Map CONTENT is validated by
#   assets/schemas/map-schema.json via services/map_validation.map_errors();
#   MapHeader deliberately does not re-encode that schema.
from datetime import datetime
from typing import Annotated, Any, Dict, List, Literal, Optional

from pydantic import (
    AwareDatetime,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictBool,
    StrictFloat,
    StrictInt,
    StringConstraints,
    model_validator,
)

# --- Shared field types -----------------------------------------------------

UUID_PATTERN = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
WORKSHOP_LEVEL_PREFIX = "workshop:"
LEVEL_ID_PATTERN = rf"^(?:[a-z0-9_]{{1,64}}|workshop:{UUID_PATTERN})$"
MAP_HASH_PATTERN = r"^[0-9a-f]{64}$"
MARBLE_ID_PATTERN = r"^[a-z0-9_]{1,64}$"
SEASON_ID_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,63}$"
MAX_STEPS = 1_000_000


def _lower(value: Any) -> Any:
    return value.strip().lower() if isinstance(value, str) else value


LevelId = Annotated[str, BeforeValidator(_lower), StringConstraints(pattern=LEVEL_ID_PATTERN)]
MapHash = Annotated[str, BeforeValidator(_lower), StringConstraints(pattern=MAP_HASH_PATTERN)]
MarbleId = Annotated[str, StringConstraints(pattern=MARBLE_ID_PATTERN)]
Tag = Annotated[
    str,
    BeforeValidator(_lower),
    StringConstraints(min_length=1, max_length=24, pattern=r"^[a-z0-9][a-z0-9 _-]*$"),
]
Steps = Annotated[int, Field(ge=1, le=MAX_STEPS)]

RunStatus = Literal["verified", "rejected", "pending"]
RunSource = Literal["submit", "workshop_publish"]
WorkshopStatus = Literal["pending", "approved", "flagged", "rejected", "removed"]
ModerationActionName = Literal["approve", "reject", "remove"]
ModerationQueue = Literal["pending", "flagged"]
ReportReason = Literal["spam", "broken", "offensive", "other"]
SeasonStatus = Literal["upcoming", "active", "ended"]


# --- Campaign progress (unchanged) -------------------------------------------

class LevelProgress(BaseModel):
    completed: bool = False
    bestTime: Optional[float] = None
    medal: Optional[str] = None
    collectibles: Optional[int] = None
    collectiblesTotal: Optional[int] = None
    collectiblesPercent: Optional[int] = None


class CampaignSavePayload(BaseModel):
    version: int = 1
    freePlay: bool = False
    unlockedChapters: List[str] = Field(default_factory=lambda: ["tutorial"])
    levels: Dict[str, LevelProgress] = Field(default_factory=dict)
    unlockedMarbles: List[str] = Field(default_factory=list)
    revision: int = 0
    updatedAt: Optional[str] = None


# --- Maps ---------------------------------------------------------------------

class MapHeader(BaseModel):
    """Map fields the server reads; everything else passes through untouched."""
    model_config = ConfigDict(extra="allow")

    id: str
    name: str
    schemaVersion: int = 1
    zones: List[Any]
    spawn: Any
    goal: Optional[Dict[str, Any]] = None
    goals: Optional[List[Any]] = None
    medals: Optional[Dict[str, Any]] = None
    goalless: bool = False

    @property
    def has_finish(self) -> bool:
        return not self.goalless and bool(self.goal or self.goals)


# --- Verifier subprocess protocol (server/ghost-verifier.mjs) ----------------

class VerifierRequest(BaseModel):
    map: Dict[str, Any]
    levelId: str
    marbleId: str
    inputs: str
    claimedSteps: Optional[int] = None


class VerifierResponse(BaseModel):
    # Strict: a verifier that prints {"ok": "yes"} is broken, not "ok".
    model_config = ConfigDict(strict=True, extra="ignore")

    ok: StrictBool
    reason: Optional[str] = None
    finished: StrictBool
    steps: StrictInt = Field(ge=0)
    timeSec: StrictFloat = Field(ge=0)
    mapHash: Annotated[str, StringConstraints(pattern=MAP_HASH_PATTERN)]
    ghost: Optional[str] = None
    verifierVersion: str
    worldHash: Any = None                 # diagnostic only; never fails validation

    @property
    def accepted(self) -> bool:
        return self.ok and self.finished


# --- Runs, ghosts, leaderboards ----------------------------------------------

class RunSubmitPayload(BaseModel):
    levelId: LevelId
    mapHash: MapHash
    marbleId: MarbleId
    inputs: str = Field(min_length=1)
    claimedSteps: Steps
    displayName: Optional[str] = Field(None, max_length=64)


class RunSubmitResponse(BaseModel):
    runId: str
    status: RunStatus
    timeSec: Optional[float] = None
    steps: Optional[int] = None
    rank: Optional[int] = None
    reason: Optional[str] = None
    ghostId: Optional[str] = None
    personalBest: bool = False


class RunRecord(BaseModel):
    """marbles/runs/{runId}.json — every submitted run, whatever its status."""
    recordVersion: Literal[1] = 1
    runId: str
    levelId: LevelId
    playerKey: str
    displayName: str
    marbleId: MarbleId
    mapHash: MapHash                       # as submitted by the client
    inputs: str                            # m3i1: track, kept for re-verification/audit
    claimedSteps: int
    status: RunStatus
    reason: Optional[str] = None
    source: RunSource = "submit"
    steps: Optional[int] = None            # verifier result, not the claim
    timeSec: Optional[float] = None
    verifiedMapHash: Optional[MapHash] = None
    verifierVersion: Optional[str] = None
    worldHash: Optional[List[int]] = None
    ghostId: Optional[str] = None
    submittedAt: AwareDatetime
    verifiedAt: Optional[AwareDatetime] = None
    attempts: int = 0                      # verifier invocations
    lastError: Optional[str] = None        # last verifier failure (pending runs)


class PendingRunMarker(BaseModel):
    """marbles/runs-pending/{runId}.json — runs waiting for re-verification."""
    runId: str
    levelId: LevelId
    submittedAt: AwareDatetime


class GhostRecord(BaseModel):
    """marbles/ghosts/{ghostId}.meta.json (blob in {ghostId}.txt)."""
    ghostId: str
    runId: str
    levelId: LevelId
    playerKey: str
    displayName: str
    marbleId: MarbleId
    timeSec: float
    steps: int
    mapHash: MapHash
    verifierVersion: Optional[str] = None
    createdAt: AwareDatetime


class GhostResponse(BaseModel):
    ghostId: str
    runId: str
    levelId: str
    timeSec: float
    steps: int
    marbleId: str
    displayName: str
    blob: str


class BoardRow(BaseModel):
    """One verified run, as kept in the leaderboard and run-ledger records."""
    runId: str
    ghostId: Optional[str] = None
    playerKey: str
    displayName: str
    timeSec: float
    steps: int
    marbleId: str
    submittedAt: AwareDatetime

    def sort_key(self):
        return (self.steps, self.submittedAt, self.runId)


class LeaderboardRecord(BaseModel):
    """marbles/boards/{levelId}.json — best verified run per player, sorted."""
    levelId: LevelId
    updatedAt: AwareDatetime
    entries: List[BoardRow] = Field(default_factory=list)


class RunLedger(BaseModel):
    """marbles/ledgers/{levelId}.json — every verified run (season standings)."""
    levelId: LevelId
    updatedAt: AwareDatetime
    runs: List[BoardRow] = Field(default_factory=list)


class LeaderboardEntry(BaseModel):
    rank: int
    runId: str
    ghostId: Optional[str] = None
    playerKey: str
    displayName: str
    timeSec: float
    steps: int
    marbleId: str
    submittedAt: datetime


class LeaderboardResponse(BaseModel):
    levelId: str
    total: int = 0
    entries: List[LeaderboardEntry] = Field(default_factory=list)


class RunStatusResponse(RunSubmitResponse):
    levelId: str
    submittedAt: datetime


class ReverifyPayload(BaseModel):
    limit: int = Field(20, ge=1, le=200)
    runIds: Optional[List[str]] = Field(None, max_length=200)


class ReverifyResult(BaseModel):
    runId: str
    status: RunStatus
    reason: Optional[str] = None


class ReverifyResponse(BaseModel):
    processed: int
    verified: int
    rejected: int
    pending: int
    remaining: int
    stoppedEarly: bool = False
    results: List[ReverifyResult] = Field(default_factory=list)


# --- Workshop ------------------------------------------------------------------

class WorkshopSolution(BaseModel):
    marbleId: MarbleId
    inputs: str = Field(min_length=1)
    claimedSteps: Steps


class WorkshopPublishPayload(BaseModel):
    mapJson: str
    solution: WorkshopSolution
    title: Optional[str] = Field(None, max_length=64)
    description: Optional[str] = Field(None, max_length=500)
    tags: List[Tag] = Field(default_factory=list, max_length=8)
    displayName: Optional[str] = Field(None, max_length=64)


class WorkshopPublishResponse(BaseModel):
    id: str
    levelId: str
    status: WorkshopStatus
    shareUrl: str
    verifiedTimeSec: float
    verifiedSteps: int
    mapHash: str
    runId: str


class ModerationEvent(BaseModel):
    action: Literal["approve", "reject", "remove", "flag"]
    fromStatus: WorkshopStatus
    toStatus: WorkshopStatus
    by: Literal["moderator", "reports"]
    note: Optional[str] = None
    at: AwareDatetime


class WorkshopMapRecord(BaseModel):
    """marbles/workshop/maps/{id}.json — the published map and its lifecycle."""
    recordVersion: Literal[1] = 1
    id: str
    status: WorkshopStatus
    title: str
    description: str = ""
    tags: List[str] = Field(default_factory=list)
    name: str                              # map.name from mapJson
    mapJson: str                           # exactly as the client sent it
    mapHash: MapHash                       # verifier hash of mapJson's map
    authorKey: str
    authorName: str
    publishedAt: AwareDatetime
    updatedAt: AwareDatetime
    listedAt: Optional[AwareDatetime] = None   # first approval
    verifiedTimeSec: float
    verifiedSteps: int
    solutionRunId: str
    verifierVersion: Optional[str] = None
    reportCount: int = 0                   # distinct reports since the last moderator review
    reportReasons: Dict[str, int] = Field(default_factory=dict)  # ...by reason
    reportsTotal: int = 0
    moderation: List[ModerationEvent] = Field(default_factory=list)

    @property
    def level_id(self) -> str:
        return f"{WORKSHOP_LEVEL_PREFIX}{self.id}"


class DailyCourseResponse(BaseModel):
    """GET /v1/marbles/daily: the day's server-generated course, served as a workshop map."""
    date: str                              # UTC YYYY-MM-DD
    mapId: str                             # workshop map id (UUID): GET /workshop/{mapId}
    levelId: str                           # workshop:{mapId}: the key of its own leaderboard
    title: str
    difficulty: str
    mapHash: str
    verifiedTimeSec: float
    verifiedSteps: int
    shareUrl: str


class WorkshopListItem(BaseModel):
    """Row of marbles/workshop/index/approved.json and of GET /workshop."""
    id: str
    levelId: str
    title: str
    description: str = ""
    tags: List[str] = Field(default_factory=list)
    name: str
    authorKey: str
    authorName: str
    mapHash: str
    verifiedTimeSec: float
    verifiedSteps: int
    publishedAt: AwareDatetime
    listedAt: Optional[AwareDatetime] = None

    @classmethod
    def from_record(cls, record: WorkshopMapRecord) -> "WorkshopListItem":
        return cls(levelId=record.level_id, **record.model_dump(include=set(cls.model_fields) - {"levelId"}))


class WorkshopIndex(BaseModel):
    """marbles/workshop/index/approved.json"""
    updatedAt: AwareDatetime
    items: List[WorkshopListItem] = Field(default_factory=list)


class WorkshopListResponse(BaseModel):
    items: List[WorkshopListItem] = Field(default_factory=list)
    nextCursor: Optional[str] = None


class WorkshopMapResponse(WorkshopListItem):
    status: WorkshopStatus
    mapJson: str


class ReportPayload(BaseModel):
    reason: ReportReason
    note: Optional[str] = Field(None, max_length=500)


class Report(BaseModel):
    """marbles/workshop/reports/{mapId}/{reporterKey}.json"""
    mapId: str
    reporterKey: str
    reason: ReportReason
    note: Optional[str] = None
    createdAt: AwareDatetime


class ReportResponse(BaseModel):
    mapId: str
    received: bool = True


class ModerationItem(BaseModel):
    """marbles/workshop/moderation/{mapId}.json — exists while the map is queued."""
    mapId: str
    queue: ModerationQueue
    title: str
    authorKey: str
    authorName: str
    queuedAt: AwareDatetime
    reportCount: int = 0
    reportReasons: Dict[str, int] = Field(default_factory=dict)


class ModerationQueueEntry(ModerationItem):
    levelId: str
    status: WorkshopStatus
    publishedAt: datetime
    reports: List[Report] = Field(default_factory=list)


class ModerationQueueResponse(BaseModel):
    items: List[ModerationQueueEntry] = Field(default_factory=list)


class ModerationActionPayload(BaseModel):
    action: ModerationActionName
    note: Optional[str] = Field(None, max_length=1000)


class ModerationActionResponse(BaseModel):
    mapId: str
    previousStatus: WorkshopStatus
    status: WorkshopStatus
    at: datetime


# --- Seasons --------------------------------------------------------------------

class SeasonUpsertPayload(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    startsAt: AwareDatetime
    endsAt: AwareDatetime
    levelIds: List[LevelId] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def _check_window(self):
        if self.endsAt <= self.startsAt:
            raise ValueError("endsAt must be after startsAt")
        if len(set(self.levelIds)) != len(self.levelIds):
            raise ValueError("levelIds must be unique")
        return self


class SeasonRecord(BaseModel):
    """marbles/seasons/{id}.json. Status is derived from the window on read."""
    id: Annotated[str, StringConstraints(pattern=SEASON_ID_PATTERN)]
    name: str
    startsAt: AwareDatetime
    endsAt: AwareDatetime
    levelIds: List[LevelId]
    createdAt: AwareDatetime
    updatedAt: AwareDatetime

    def status_at(self, now: datetime) -> SeasonStatus:
        if now < self.startsAt:
            return "upcoming"
        if now < self.endsAt:
            return "active"
        return "ended"


class Season(BaseModel):
    id: str
    name: str
    startsAt: datetime
    endsAt: datetime
    levelIds: List[str]
    status: SeasonStatus

    @classmethod
    def from_record(cls, record: SeasonRecord, now: datetime) -> "Season":
        return cls(
            id=record.id,
            name=record.name,
            startsAt=record.startsAt,
            endsAt=record.endsAt,
            levelIds=list(record.levelIds),
            status=record.status_at(now),
        )


class SeasonListResponse(BaseModel):
    seasons: List[Season] = Field(default_factory=list)


class StandingLevel(BaseModel):
    levelId: str
    runId: str
    ghostId: Optional[str] = None
    steps: int
    timeSec: float
    marbleId: str
    submittedAt: datetime


class StandingEntry(BaseModel):
    rank: int
    playerKey: str
    displayName: str
    levelsFinished: int
    totalSteps: int
    totalTimeSec: float
    levels: List[StandingLevel] = Field(default_factory=list)


class SeasonStandingsResponse(BaseModel):
    season: Season
    levelCount: int
    total: int
    entries: List[StandingEntry] = Field(default_factory=list)
