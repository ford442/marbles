"""Admin token guard and the in-process token-bucket rate limiter."""
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from conftest import FakeClock, admin_headers, auth, new_token, publish_body, run_body
from storage.config import RateLimit, parse_rate
from storage.ratelimit import TokenBucketLimiter, client_ip

ADMIN_ROUTES = [
    ("get", "/v1/marbles/admin/moderation", None),
    ("post", "/v1/marbles/admin/moderation/11111111-2222-4333-8444-555555555555", {"action": "approve"}),
    ("post", "/v1/marbles/admin/runs/reverify", None),
    ("put", "/v1/marbles/admin/seasons/s1", {"name": "S1", "startsAt": "2026-01-01T00:00:00Z",
                                             "endsAt": "2026-02-01T00:00:00Z", "levelIds": ["tutorial"]}),
]


class TestAdminAuth:
    @pytest.mark.parametrize("method,path,body", ADMIN_ROUTES)
    def test_disabled_without_env(self, client, env, method, path, body):
        env.setenv("MARBLES_ADMIN_TOKEN", None)
        res = client.request(method.upper(), path, json=body, headers=admin_headers("anything"))
        assert res.status_code == 503

    @pytest.mark.parametrize("method,path,body", ADMIN_ROUTES)
    def test_bad_or_missing_token_is_403(self, client, method, path, body):
        assert client.request(method.upper(), path, json=body, headers=admin_headers("wrong")).status_code == 403
        assert client.request(method.upper(), path, json=body).status_code == 403

    def test_device_token_is_not_an_admin_token(self, client):
        res = client.get("/v1/marbles/admin/moderation", headers=auth(new_token()))
        assert res.status_code == 403

    def test_good_token(self, client):
        assert client.get("/v1/marbles/admin/moderation", headers=admin_headers()).status_code == 200


class TestRateLimitParsing:
    def test_parse(self):
        assert parse_rate("5/day") == RateLimit(5, 86400.0)
        assert parse_rate("60/hour") == RateLimit(60, 3600.0)
        assert parse_rate("100/30s") == RateLimit(100, 30.0)
        assert parse_rate("off") is None and parse_rate("0") is None
        with pytest.raises(ValueError):
            parse_rate("lots")


class TestTokenBucket:
    def test_refill_and_retry_after(self):
        clock = FakeClock()
        limiter = TokenBucketLimiter(clock=clock)
        limit = RateLimit(2, 60.0)  # one token per 30 s
        assert limiter.acquire([("k", limit)]) == 0
        assert limiter.acquire([("k", limit)]) == 0
        assert limiter.acquire([("k", limit)]) == pytest.approx(30.0)
        clock.advance(29)
        assert limiter.acquire([("k", limit)]) == pytest.approx(1.0)
        clock.advance(1)
        assert limiter.acquire([("k", limit)]) == 0

    def test_all_or_nothing_across_keys(self):
        clock = FakeClock()
        limiter = TokenBucketLimiter(clock=clock)
        device, ip = RateLimit(1, 100.0), RateLimit(5, 100.0)
        assert limiter.acquire([("dev:a", device), ("ip:x", ip)]) == 0
        assert limiter.acquire([("dev:a", device), ("ip:x", ip)]) > 0  # device empty: ip not charged
        for _ in range(4):
            assert limiter.acquire([(f"dev:{_}", device), ("ip:x", ip)]) == 0
        assert limiter.acquire([("dev:new", device), ("ip:x", ip)]) > 0  # ip now empty

    def test_prunes_idle_buckets(self):
        clock = FakeClock()
        limiter = TokenBucketLimiter(clock=clock, max_idle_keys=10)
        limit = RateLimit(1, 1.0)
        for i in range(20):
            limiter.acquire([(f"k{i}", limit)])
        clock.advance(5)
        limiter.acquire([("trigger", limit)])
        assert len(limiter._buckets) <= 11


class TestRateLimitedRoutes:
    def test_publish_device_limit_429_with_retry_after(self, client, env):
        token = new_token()
        for _ in range(5):
            assert client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(token)).status_code == 201
        res = client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(token))
        assert res.status_code == 429
        retry = int(res.headers["Retry-After"])
        assert 0 < retry <= 86400 // 5
        # Another device from the same IP is still fine (IP limit is 20/day).
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(new_token())).status_code == 201
        env.clock.advance(retry)
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(token)).status_code == 201

    def test_publish_ip_limit(self, client, env):
        env.setenv("MARBLES_RATE_PUBLISH_IP", "2/day")
        for _ in range(2):
            assert client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(new_token())).status_code == 201
        res = client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(new_token()))
        assert res.status_code == 429 and "Retry-After" in res.headers

    def test_rejected_requests_still_count(self, client, env):
        env.setenv("MARBLES_RATE_PUBLISH_DEVICE", "1/hour")
        token = new_token()
        bad = publish_body()
        bad["mapJson"] = "nope"
        assert client.post("/v1/marbles/workshop", json=bad, headers=auth(token)).status_code == 400
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers=auth(token)).status_code == 429

    def test_run_submit_limit(self, client, env):
        env.setenv("MARBLES_RATE_RUN_DEVICE", "3/hour")
        token = new_token()
        for _ in range(3):
            assert client.post("/v1/marbles/runs", json=run_body(steps=600), headers=auth(token)).status_code == 200
        res = client.post("/v1/marbles/runs", json=run_body(steps=600), headers=auth(token))
        assert res.status_code == 429 and int(res.headers["Retry-After"]) == 1200

    def test_report_limit(self, client, env, publish):
        env.setenv("MARBLES_RATE_REPORT_DEVICE", "2/hour")
        token = new_token()
        ids = [publish()["id"] for _ in range(3)]
        for map_id in ids[:2]:
            res = client.post(f"/v1/marbles/workshop/{map_id}/report", json={"reason": "spam"}, headers=auth(token))
            assert res.status_code == 201
        res = client.post(f"/v1/marbles/workshop/{ids[2]}/report", json={"reason": "spam"}, headers=auth(token))
        assert res.status_code == 429

    def test_limits_can_be_disabled(self, client, env):
        env.setenv("MARBLES_RATE_RUN_DEVICE", "off")
        env.setenv("MARBLES_RATE_RUN_IP", "1/hour")
        env.setenv("MARBLES_RATE_RUN_IP", "off")
        token = new_token()
        for _ in range(3):
            assert client.post("/v1/marbles/runs", json=run_body(steps=600), headers=auth(token)).status_code == 200

    def test_forwarded_for_only_when_trusted(self, client, env):
        env.setenv("MARBLES_RATE_PUBLISH_IP", "1/day")
        spoof = {"X-Forwarded-For": "203.0.113.9"}
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers={**auth(new_token()), **spoof}).status_code == 201
        # Untrusted: the header is ignored, so a new "address" does not help.
        other = {"X-Forwarded-For": "198.51.100.7"}
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers={**auth(new_token()), **other}).status_code == 429

        env.setenv("MARBLES_TRUST_PROXY", "1")
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers={**auth(new_token()), **other}).status_code == 201
        assert client.post("/v1/marbles/workshop", json=publish_body(), headers={**auth(new_token()), **other}).status_code == 429


class TestClientIp:
    def _app(self, hops):
        app = FastAPI()

        @app.get("/ip")
        def ip(request: Request):
            return {"ip": client_ip(request, hops)}

        return TestClient(app)

    def test_hops(self):
        chain = {"X-Forwarded-For": "1.1.1.1, 10.0.0.1, 10.0.0.2"}
        assert self._app(0).get("/ip", headers=chain).json()["ip"] == "testclient"
        assert self._app(1).get("/ip", headers=chain).json()["ip"] == "10.0.0.2"
        assert self._app(2).get("/ip", headers=chain).json()["ip"] == "10.0.0.1"
        assert self._app(5).get("/ip", headers=chain).json()["ip"] == "1.1.1.1"
        assert self._app(1).get("/ip").json()["ip"] == "testclient"
