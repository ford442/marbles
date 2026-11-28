# Wall clock for stored timestamps. Services call `clock.utcnow()` through the
# module (not `from .clock import utcnow`) so tests can monkeypatch it.
from datetime import datetime, timezone


def utcnow() -> datetime:
    return datetime.now(timezone.utc)
