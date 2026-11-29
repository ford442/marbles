# Storage keys for the Marbles records (layout documented in backend/README.md)
from ..config import STORAGE_MAP


def _folder(kind: str) -> str:
    return STORAGE_MAP[kind]["folder"]


RUN_PENDING_PREFIX = _folder("marbles_run_pending")
SEASON_PREFIX = _folder("marbles_season")
WORKSHOP_MAP_PREFIX = f"{_folder('marbles_workshop')}maps/"
WORKSHOP_QUEUE_PREFIX = f"{_folder('marbles_workshop')}moderation/"
WORKSHOP_REPORT_PREFIX = f"{_folder('marbles_workshop')}reports/"
WORKSHOP_APPROVED_INDEX = f"{_folder('marbles_workshop')}index/approved.json"


def run_key(run_id: str) -> str:
    return f"{_folder('marbles_run')}{run_id}.json"


def pending_run_key(run_id: str) -> str:
    return f"{RUN_PENDING_PREFIX}{run_id}.json"


def ghost_blob_key(ghost_id: str) -> str:
    return f"{_folder('marbles_ghost')}{ghost_id}.txt"


def ghost_meta_key(ghost_id: str) -> str:
    return f"{_folder('marbles_ghost')}{ghost_id}.meta.json"


def board_key(level_id: str) -> str:
    return f"{_folder('marbles_board_v2')}{level_id}.json"


def ledger_key(level_id: str) -> str:
    return f"{_folder('marbles_ledger')}{level_id}.json"


def workshop_map_key(map_id: str) -> str:
    return f"{WORKSHOP_MAP_PREFIX}{map_id}.json"


def moderation_key(map_id: str) -> str:
    return f"{WORKSHOP_QUEUE_PREFIX}{map_id}.json"


def report_prefix(map_id: str) -> str:
    return f"{WORKSHOP_REPORT_PREFIX}{map_id}/"


def report_key(map_id: str, reporter_key: str) -> str:
    return f"{report_prefix(map_id)}{reporter_key}.json"


def season_key(season_id: str) -> str:
    return f"{SEASON_PREFIX}{season_id}.json"


def id_from_key(key: str, prefix: str, suffix: str = ".json") -> str:
    name = key[len(prefix):] if key.startswith(prefix) else key
    return name[: -len(suffix)] if suffix and name.endswith(suffix) else name
