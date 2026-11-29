# Device-token auth for Marbles cloud API (Phase 1) + admin token guard
import hashlib
import hmac
import re
from typing import Optional

from fastapi import Header, HTTPException

from .config import get_settings

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def parse_bearer_token(authorization: str | None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing bearer token")
    token = authorization[7:].strip()
    if not UUID_RE.match(token):
        raise HTTPException(status_code=401, detail="Invalid device token")
    return token


async def require_device_token(
    authorization: str = Header(..., alias="Authorization"),
) -> str:
    return parse_bearer_token(authorization)


def verify_user_id(user_id: str, token: str) -> None:
    if user_id != token:
        raise HTTPException(status_code=403, detail="User ID does not match token")


def player_key(token: str) -> str:
    """Short stable public id for a device token.

    Device tokens are bearer credentials, so stored records and API responses
    carry this hash instead (leaderboards, reports, workshop authorship).
    """
    return hashlib.sha256(f"marbles-player:{token.strip().lower()}".encode("utf-8")).hexdigest()[:16]


async def require_admin(
    x_admin_token: Optional[str] = Header(None, alias="X-Admin-Token"),
) -> None:
    """Guard for /v1/marbles/admin/*: 503 when MARBLES_ADMIN_TOKEN is unset,
    403 when the header is missing or wrong (constant-time compare)."""
    expected = get_settings().admin_token
    if not expected:
        raise HTTPException(status_code=503, detail="Admin API disabled: MARBLES_ADMIN_TOKEN is not set")
    supplied = (x_admin_token or "").encode("utf-8")
    if not hmac.compare_digest(supplied, expected.encode("utf-8")):
        raise HTTPException(status_code=403, detail="Invalid admin token")
