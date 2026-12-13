# Configuration
import os
import re
import shlex
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Dict, Optional, Tuple

# --- CONFIGURATION ---
BUCKET_NAME = os.environ.get("GCP_BUCKET_NAME")
# Handle Credentials: If provided as a raw JSON string in env var
CREDENTIALS_JSON = os.environ.get("GCP_CREDENTIALS")

# Repo checkout the API runs from (backend/storage/config.py -> repo root).
REPO_ROOT = Path(__file__).resolve().parents[2]

# --- STORAGE MAP ---
# Defines the folder structure inside the bucket
STORAGE_MAP = {
    "song":     {"folder": "songs/",    "index": "songs/_songs.json"},
    "pattern":  {"folder": "patterns/", "index": "patterns/_patterns.json"},
    "bank":     {"folder": "banks/",    "index": "banks/_banks.json"},
    "sample":   {"folder": "samples/",  "index": "samples/_samples.json"},
    "music":    {"folder": "music/",    "index": "music/_music.json"},
    "note":     {"folder": "notes/",    "index": "notes/_notes.json"},
    "shader":   {"folder": "shaders/",  "index": "shaders/_shaders.json"},
    "default":  {"folder": "misc/",     "index": "misc/_misc.json"},
    "marbles_progress": {"folder": "marbles/progress/", "index": None},
    "marbles_ghost":    {"folder": "marbles/ghosts/",   "index": None},
    # Legacy unverified top-3 boards (client-uploaded ghosts). No longer read.
    "marbles_board":    {"folder": "marbles/leaderboards/", "index": None},
    "marbles_workshop": {"folder": "marbles/workshop/", "index": None},
    # Verified runs (see backend/README.md "Storage layout").
    "marbles_run":         {"folder": "marbles/runs/",         "index": None},
    "marbles_run_pending": {"folder": "marbles/runs-pending/", "index": None},
    "marbles_board_v2":    {"folder": "marbles/boards/",       "index": None},
    "marbles_ledger":      {"folder": "marbles/ledgers/",      "index": None},
    "marbles_season":      {"folder": "marbles/seasons/",      "index": None},
}

ENABLE_LEGACY_MUSIC_API = os.environ.get("ENABLE_LEGACY_MUSIC_API", "1") == "1"

# CORS Origins
ALLOWED_ORIGINS = [
    "http://localhost:3000",
    "http://localhost:5173",
    "https://test.1ink.us",
    "https://go.1ink.us",
    "https://noahcohn.com",
]

_extra_cors = os.environ.get("MARBLES_CORS_ORIGINS", "")
if _extra_cors:
    ALLOWED_ORIGINS.extend(o.strip() for o in _extra_cors.split(",") if o.strip())


# --- MARBLES RUNTIME SETTINGS ---
# Read from the environment on first use (and again after reload_settings(),
# which tests call after changing env vars). Invalid values raise at startup:
# main.py's lifespan calls get_settings().

DEFAULT_VERIFIER_SCRIPT = REPO_ROOT / "server" / "ghost-verifier.mjs"
DEFAULT_GENERATOR_SCRIPT = REPO_ROOT / "server" / "generate-course.mjs"

_RATE_PERIODS = {
    "s": 1, "sec": 1, "second": 1, "seconds": 1,
    "m": 60, "min": 60, "minute": 60, "minutes": 60,
    "h": 3600, "hour": 3600, "hours": 3600,
    "d": 86400, "day": 86400, "days": 86400,
}
_RATE_RE = re.compile(r"^\s*(\d+)\s*/\s*(\d*)\s*([a-z]+)\s*$")

# Route class -> (env var, default) for each rate-limit key.
RATE_LIMIT_DEFAULTS: Dict[str, Tuple[str, str]] = {
    "publish:device": ("MARBLES_RATE_PUBLISH_DEVICE", "5/day"),
    "publish:ip":     ("MARBLES_RATE_PUBLISH_IP", "20/day"),
    "run:device":     ("MARBLES_RATE_RUN_DEVICE", "60/hour"),
    "run:ip":         ("MARBLES_RATE_RUN_IP", "240/hour"),
    "report:device":  ("MARBLES_RATE_REPORT_DEVICE", "10/hour"),
    "report:ip":      ("MARBLES_RATE_REPORT_IP", "30/hour"),
}


@dataclass(frozen=True)
class RateLimit:
    """`count` requests per `period_s` seconds (token bucket capacity + refill)."""
    count: int
    period_s: float

    @property
    def per_second(self) -> float:
        return self.count / self.period_s


def parse_rate(spec: str) -> Optional[RateLimit]:
    """Parse "5/day", "60/hour", "100/30s"; "off"/"0"/"" disables the limit."""
    text = (spec or "").strip().lower()
    if text in ("", "0", "off", "none", "unlimited"):
        return None
    m = _RATE_RE.match(text)
    if not m or m.group(3) not in _RATE_PERIODS:
        raise ValueError(f"Invalid rate limit {spec!r}; expected e.g. '5/day', '60/hour', '100/30s' or 'off'")
    count = int(m.group(1))
    if count <= 0:
        return None
    period = int(m.group(2) or 1) * _RATE_PERIODS[m.group(3)]
    return RateLimit(count=count, period_s=float(period))


def _env_int(name: str, default: int, minimum: int = 0) -> int:
    raw = os.environ.get(name, "").strip()
    value = int(raw) if raw else default
    if value < minimum:
        raise ValueError(f"{name} must be >= {minimum}")
    return value


def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    raw = os.environ.get(name, "").strip()
    value = float(raw) if raw else default
    if value <= minimum:
        raise ValueError(f"{name} must be > {minimum}")
    return value


@dataclass(frozen=True)
class Settings:
    storage_mode: str
    bucket_name: Optional[str]
    assets_dir: Path
    verifier_cmd: Tuple[str, ...]
    verifier_timeout_s: float
    verifier_concurrency: int
    daily_salt: Optional[str]
    generator_cmd: Tuple[str, ...]
    generator_timeout_s: float
    run_max_bytes: int
    workshop_max_bytes: int
    ghost_max_bytes: int
    report_flag_threshold: int
    admin_token: Optional[str]
    trust_proxy_hops: int
    share_base_url: Optional[str]
    rate_limits: Dict[str, Optional[RateLimit]] = field(default_factory=dict)

    @classmethod
    def from_env(cls) -> "Settings":
        bucket_name = os.environ.get("GCP_BUCKET_NAME") or None
        mode = (os.environ.get("MARBLES_STORAGE") or ("gcs" if bucket_name else "memory")).strip().lower()
        if mode not in ("gcs", "memory"):
            raise ValueError(f"MARBLES_STORAGE must be 'gcs' or 'memory', got {mode!r}")
        if mode == "gcs" and not bucket_name:
            raise ValueError("MARBLES_STORAGE=gcs requires GCP_BUCKET_NAME")

        cmd_env = os.environ.get("MARBLES_VERIFIER_CMD", "").strip()
        verifier_cmd = tuple(shlex.split(cmd_env)) if cmd_env else (
            "node", "--experimental-strip-types", "--no-warnings", str(DEFAULT_VERIFIER_SCRIPT),
        )

        gen_env = os.environ.get("MARBLES_GENERATOR_CMD", "").strip()
        generator_cmd = tuple(shlex.split(gen_env)) if gen_env else (
            "node", "--experimental-strip-types", "--no-warnings", str(DEFAULT_GENERATOR_SCRIPT),
        )

        rate_limits = {
            key: parse_rate(os.environ.get(env_name, default))
            for key, (env_name, default) in RATE_LIMIT_DEFAULTS.items()
        }

        share_base = os.environ.get("MARBLES_SHARE_BASE_URL", "").strip() or None

        return cls(
            storage_mode=mode,
            bucket_name=bucket_name,
            assets_dir=Path(os.environ.get("MARBLES_ASSETS_DIR") or (REPO_ROOT / "assets")),
            verifier_cmd=verifier_cmd,
            verifier_timeout_s=_env_float("MARBLES_VERIFIER_TIMEOUT_S", 30.0),
            verifier_concurrency=_env_int("MARBLES_VERIFIER_CONCURRENCY", 2, minimum=1),
            daily_salt=os.environ.get("MARBLES_DAILY_SALT") or None,
            generator_cmd=generator_cmd,
            generator_timeout_s=_env_float("MARBLES_GENERATOR_TIMEOUT_S", 120.0),
            run_max_bytes=_env_int("MARBLES_RUN_MAX_BYTES", 65536, minimum=1),
            workshop_max_bytes=_env_int("MARBLES_WORKSHOP_MAX_BYTES", 2097152, minimum=1),
            ghost_max_bytes=_env_int("MARBLES_GHOST_MAX_BYTES", 163840, minimum=1),
            report_flag_threshold=_env_int("MARBLES_REPORT_FLAG_THRESHOLD", 3, minimum=1),
            admin_token=os.environ.get("MARBLES_ADMIN_TOKEN") or None,
            trust_proxy_hops=_env_int("MARBLES_TRUST_PROXY", 0),
            share_base_url=share_base,
            rate_limits=rate_limits,
        )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings.from_env()


def reload_settings() -> Settings:
    """Re-read the environment (tests; config changes without restart)."""
    get_settings.cache_clear()
    return get_settings()
