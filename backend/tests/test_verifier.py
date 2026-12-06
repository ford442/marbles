"""The verifier subprocess runner (protocol, failures, timeout, concurrency)."""
import asyncio
import json
import shlex
import sys
import time

import pytest

from conftest import FAKE_VERIFIER, manifest_map, track
from fake_verifier import canonical_map_hash
from storage.config import DEFAULT_VERIFIER_SCRIPT, Settings
from storage.services.verifier import VerifierUnavailable, verify_run


def verify(steps=600, claimed=600, level_id="tutorial"):
    return asyncio.run(verify_run(manifest_map(level_id), level_id, "classic_red", track(steps), claimed))


def test_default_command_points_at_repo_verifier(monkeypatch):
    monkeypatch.delenv("MARBLES_VERIFIER_CMD", raising=False)
    cmd = Settings.from_env().verifier_cmd
    assert cmd[:3] == ("node", "--experimental-strip-types", "--no-warnings")
    assert cmd[3] == str(DEFAULT_VERIFIER_SCRIPT) and cmd[3].endswith("server/ghost-verifier.mjs")


def test_command_is_shlex_split(monkeypatch):
    monkeypatch.setenv("MARBLES_VERIFIER_CMD", "node --flag '/path with spaces/v.mjs'")
    assert Settings.from_env().verifier_cmd == ("node", "--flag", "/path with spaces/v.mjs")


def test_verdict(env):
    result = verify(600, 600)
    assert result.ok and result.finished and result.accepted
    assert result.steps == 600 and result.mapHash == canonical_map_hash(manifest_map("tutorial"))
    assert result.ghost.startswith("m3g1:") and result.verifierVersion == "fake-1"

    rejected = verify(600, 601)
    assert not rejected.ok and rejected.reason.startswith("claimed-steps-mismatch")


def test_request_shape(env, tmp_path):
    log = tmp_path / "req.log"
    env.setenv("FAKE_VERIFIER_LOG", str(log))
    asyncio.run(verify_run({"id": "m"}, "workshop:x", "classic_red", "m3i1:AAAA", None))
    request = json.loads(log.read_text())
    assert request == {"map": {"id": "m"}, "levelId": "workshop:x", "marbleId": "classic_red", "inputs": "m3i1:AAAA"}


@pytest.mark.parametrize("mode,needle", [
    ("crash", "exited with status 3"),
    ("garbage", "unparsable"),
    ("badshape", "failed validation"),
])
def test_failures_raise_unavailable(env, mode, needle):
    env.setenv("FAKE_VERIFIER_MODE", mode)
    with pytest.raises(VerifierUnavailable, match=needle):
        verify()


def test_missing_executable(env):
    env.setenv("MARBLES_VERIFIER_CMD", "/definitely/not/here --x")
    with pytest.raises(VerifierUnavailable, match="could not start"):
        verify()


def test_timeout_kills_process_group(env, tmp_path):
    # A shell wrapper whose child would outlive a plain proc.kill().
    marker = tmp_path / "survivor"
    script = f"(sleep 1.2; touch {shlex.quote(str(marker))}) & wait"
    env.setenv("MARBLES_VERIFIER_CMD", f"sh -c {shlex.quote(script)}")
    env.setenv("MARBLES_VERIFIER_TIMEOUT_S", "0.3")
    started = time.monotonic()
    with pytest.raises(VerifierUnavailable, match="timed out"):
        verify()
    assert time.monotonic() - started < 1.2
    time.sleep(1.8)
    assert not marker.exists(), "the verifier's children must be killed with it"


def test_stray_log_lines_before_response_are_tolerated(env, tmp_path):
    wrapper = tmp_path / "noisy.py"
    wrapper.write_text(
        "import runpy\n"
        "print('warming up physics...')\n"
        f"runpy.run_path({str(FAKE_VERIFIER)!r}, run_name='__main__')\n"
    )
    env.setenv("MARBLES_VERIFIER_CMD", f"{shlex.quote(sys.executable)} {shlex.quote(str(wrapper))}")
    assert verify().accepted


def test_concurrency_is_bounded(env, tmp_path):
    env.setenv("MARBLES_VERIFIER_CONCURRENCY", "2")
    log = tmp_path / "spans.log"
    script = tmp_path / "slow.py"
    script.write_text(
        "import json, sys, time\n"
        "sys.stdin.read()\n"
        "t0 = time.monotonic()\n"
        "time.sleep(0.4)\n"
        f"open({str(log)!r}, 'a').write(f'{{t0}} {{time.monotonic()}}\\n')\n"
        "print(json.dumps({'ok': True, 'reason': None, 'finished': True, 'steps': 1, 'timeSec': 0.0,"
        " 'mapHash': '0' * 64, 'ghost': None, 'verifierVersion': 't'}))\n"
    )
    env.setenv("MARBLES_VERIFIER_CMD", f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}")

    async def many():
        return await asyncio.gather(*(verify_run({}, "tutorial", "classic_red", "m3i1:AA==", None) for _ in range(5)))

    assert len(asyncio.run(many())) == 5
    spans = [tuple(map(float, line.split())) for line in log.read_text().splitlines()]
    events = sorted([(s, 1) for s, _ in spans] + [(e, -1) for _, e in spans])
    running = peak = 0
    for _, delta in events:
        running += delta
        peak = max(peak, running)
    assert peak <= 2
