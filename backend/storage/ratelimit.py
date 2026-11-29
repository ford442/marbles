"""In-process token-bucket rate limiting for the Marbles API.

Each route class (`publish`, `run`, `report`) has a per-device-token and a
per-client-IP limit (config.RATE_LIMIT_DEFAULTS, overridable via env). A
request consumes one token from BOTH buckets or from neither; when either is
empty the route answers 429 with `Retry-After` (whole seconds).

Per-process only: buckets live in this process's memory, so N API instances
allow N x the limit and a restart refills every bucket. A multi-instance
deploy needs a shared store (e.g. Redis) behind `TokenBucketLimiter.acquire`.
"""
from __future__ import annotations

import math
import threading
import time
from typing import Callable, Dict, Iterable, Optional, Tuple

from fastapi import Depends, HTTPException, Request

from .auth import require_device_token
from .config import RateLimit, get_settings


class TokenBucketLimiter:
    def __init__(self, clock: Callable[[], float] = time.monotonic, max_idle_keys: int = 50_000) -> None:
        self._clock = clock
        self._max_idle_keys = max_idle_keys
        # key -> (tokens, last_update, limit)
        self._buckets: Dict[str, Tuple[float, float, RateLimit]] = {}
        self._lock = threading.Lock()

    def _tokens(self, key: str, limit: RateLimit, now: float) -> float:
        state = self._buckets.get(key)
        if state is None or state[2] != limit:
            return float(limit.count)
        tokens, updated, _ = state
        return min(float(limit.count), tokens + max(0.0, now - updated) * limit.per_second)

    def acquire(self, checks: Iterable[Tuple[str, RateLimit]]) -> float:
        """Take one token from every bucket in `checks`, or none.

        Returns 0.0 when allowed, else the seconds until all buckets have a token.
        """
        checks = list(checks)
        with self._lock:
            now = self._clock()
            levels = [(key, limit, self._tokens(key, limit, now)) for key, limit in checks]
            wait = max(((1.0 - tokens) / limit.per_second for _, limit, tokens in levels if tokens < 1.0), default=0.0)
            spend = 0.0 if wait > 0 else 1.0
            for key, limit, tokens in levels:
                self._buckets[key] = (tokens - spend, now, limit)
            if len(self._buckets) > self._max_idle_keys:
                self._prune(now)
            return wait

    def _prune(self, now: float) -> None:
        # A full bucket is indistinguishable from a missing one.
        full = [k for k, (_, _, limit) in self._buckets.items() if self._tokens(k, limit, now) >= limit.count]
        for key in full:
            del self._buckets[key]

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()


_limiter = TokenBucketLimiter()


def get_rate_limiter() -> TokenBucketLimiter:
    return _limiter


def set_rate_limiter(limiter: TokenBucketLimiter) -> None:
    """Swap the limiter (tests inject one with a fake clock)."""
    global _limiter
    _limiter = limiter


def client_ip(request: Request, trust_proxy_hops: int) -> Optional[str]:
    """Client address; X-Forwarded-For is honoured only with MARBLES_TRUST_PROXY=N.

    N is the number of trusted proxies in front of the API: the address the
    outermost trusted proxy saw is the N-th entry from the right.
    """
    if trust_proxy_hops > 0:
        header = request.headers.get("x-forwarded-for", "")
        hops = [part.strip() for part in header.split(",") if part.strip()]
        if hops:
            return hops[-trust_proxy_hops] if len(hops) >= trust_proxy_hops else hops[0]
    return request.client.host if request.client else None


def rate_limited(route_class: str):
    """Dependency: device-token auth + the route class's device/IP limits.

    Returns the device token, so routes use it in place of require_device_token.
    """

    async def _dependency(request: Request, token: str = Depends(require_device_token)) -> str:
        settings = get_settings()
        checks = []
        device_limit = settings.rate_limits.get(f"{route_class}:device")
        if device_limit:
            checks.append((f"{route_class}:device:{token.lower()}", device_limit))
        ip_limit = settings.rate_limits.get(f"{route_class}:ip")
        ip = client_ip(request, settings.trust_proxy_hops) if ip_limit else None
        if ip_limit and ip:
            checks.append((f"{route_class}:ip:{ip}", ip_limit))
        if checks:
            wait = get_rate_limiter().acquire(checks)
            if wait > 0:
                retry_after = max(1, math.ceil(wait))
                raise HTTPException(
                    status_code=429,
                    detail=f"Rate limit exceeded for {route_class}; retry in {retry_after}s",
                    headers={"Retry-After": str(retry_after)},
                )
        return token

    _dependency.__name__ = f"rate_limited_{route_class}"
    return _dependency
