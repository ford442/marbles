"""Opt-in contract check against the real Node verifier (server/ghost-verifier.mjs).

Skipped unless MARBLES_TEST_REAL_VERIFIER=1 (needs Node 22 and `npm ci`):
    MARBLES_TEST_REAL_VERIFIER=1 python -m pytest backend/tests/test_real_verifier.py -q
"""
import json
import os
import shutil
import subprocess

import pytest

from conftest import REPO_ROOT, auth, new_token

pytestmark = pytest.mark.skipif(
    os.environ.get("MARBLES_TEST_REAL_VERIFIER") != "1" or shutil.which("node") is None,
    reason="set MARBLES_TEST_REAL_VERIFIER=1 (Node 22 + npm ci) to run against server/ghost-verifier.mjs",
)

# Same recipe as `ghost-verifier.mjs --self-test`: the tutorial's authored
# solution, trimmed to the step the goal is reached.
MAKE_TRACK = """
for (const m of ['log', 'info', 'warn', 'debug']) console[m] = (...a) => process.stderr.write(a.join(' ') + '\\n');
const fs = await import('node:fs');
const { verifyRun } = await import('./server/verify-run.ts');
const { mapToRuntimeLevel } = await import('./src/levels/map-normalize.js');
const { buildRunWorld } = await import('./src/game/ranked/run-world.ts');
const { trackFromSolution, trimTrack, encodeInputTrackString } = await import('./src/game/ranked/input-track.ts');
const { marblesInfo } = await import('./src/marbles_data.js');
const map = JSON.parse(fs.readFileSync('assets/maps/tutorial.json', 'utf8'));
const info = marblesInfo.find((m) => m.id === 'classic_red');
const { worldHash } = await buildRunWorld(mapToRuntimeLevel(map, 'json'), info);
const track = trackFromSolution(map.solution.inputs, info.id, worldHash);
const probe = await verifyRun({ map, marbleId: info.id, inputs: encodeInputTrackString(track) });
process.stdout.write(JSON.stringify({ inputs: encodeInputTrackString(trimTrack(track, probe.steps)), steps: probe.steps, mapHash: probe.mapHash }));
"""


@pytest.fixture
def real_verifier(env):
    env.setenv("MARBLES_VERIFIER_CMD", None)  # default: node ... server/ghost-verifier.mjs
    env.setenv("MARBLES_VERIFIER_TIMEOUT_S", "120")
    proc = subprocess.run(
        ["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", MAKE_TRACK],
        cwd=REPO_ROOT, capture_output=True, text=True, timeout=180,
    )
    assert proc.returncode == 0, proc.stderr[-2000:]
    return json.loads(proc.stdout)


def test_tutorial_run_round_trip(client, real_verifier):
    track = real_verifier
    token = new_token()
    body = {"levelId": "tutorial", "mapHash": track["mapHash"], "marbleId": "classic_red",
            "inputs": track["inputs"], "claimedSteps": track["steps"]}
    res = client.post("/v1/marbles/runs", json=body, headers=auth(token))
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["status"] == "verified" and data["steps"] == track["steps"] and data["ghostId"]
    ghost = client.get(f"/v1/marbles/ghosts/{data['ghostId']}", headers=auth(token)).json()
    assert ghost["levelId"] == "tutorial" and ghost["blob"].startswith("m3g1:")

    res = client.post("/v1/marbles/runs", json={**body, "claimedSteps": track["steps"] + 1}, headers=auth(token))
    assert res.json()["status"] == "rejected" and res.json()["reason"].startswith("claimed-steps-mismatch")
    res = client.post("/v1/marbles/runs", json={**body, "mapHash": "0" * 64}, headers=auth(token))
    assert res.status_code == 409
