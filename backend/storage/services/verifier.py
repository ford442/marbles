"""Ghost verifier: replay a run's input track in the headless physics sim.

The sim is a Node CLI (`server/ghost-verifier.mjs`, Node 22 + a repo
checkout on the API host). Protocol: write ONE JSON request object to stdin,
close stdin, read ONE JSON response object from stdout. Exit code 0 even when
the run is rejected; a non-zero exit, a timeout or unparsable stdout means the
verifier itself failed (VerifierUnavailable) and callers store the run as
`pending` (never ranked) or refuse the publish.

Env: MARBLES_VERIFIER_CMD (shlex-split; default `node --experimental-strip-types
--no-warnings <repo>/server/ghost-verifier.mjs`), MARBLES_VERIFIER_TIMEOUT_S
(default 30, the process is killed on timeout), MARBLES_VERIFIER_CONCURRENCY
(default 2 concurrent processes per API process).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import threading
import weakref
from typing import Any, Dict, Optional, Sequence

from pydantic import ValidationError

from ..config import REPO_ROOT, get_settings
from ..models_marbles import VerifierRequest, VerifierResponse

logger = logging.getLogger(__name__)

_STDERR_TAIL = 500


class VerifierUnavailable(Exception):
    """The verifier could not produce a verdict (not: the run was rejected)."""


_semaphores: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, tuple[int, asyncio.Semaphore]]" = weakref.WeakKeyDictionary()
_sem_guard = threading.Lock()


def _semaphore(size: int) -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    with _sem_guard:
        entry = _semaphores.get(loop)
        if entry is None or entry[0] != size:
            entry = (size, asyncio.Semaphore(size))
            _semaphores[loop] = entry
        return entry[1]


def _kill(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    try:
        # start_new_session=True made the child a process-group leader, so a
        # wrapper (`sh -c ...`) dies together with whatever it spawned.
        if hasattr(os, "killpg"):
            os.killpg(proc.pid, signal.SIGKILL)
        else:  # pragma: no cover - non-POSIX
            proc.kill()
    except (ProcessLookupError, PermissionError):
        pass


def _tail(data: bytes) -> str:
    text = data.decode("utf-8", errors="replace").strip()
    return text[-_STDERR_TAIL:]


def _parse_stdout(stdout: bytes) -> Any:
    text = stdout.decode("utf-8", errors="replace").strip()
    if not text:
        raise ValueError("empty stdout")
    try:
        return json.loads(text)
    except ValueError:
        # Tolerate stray log lines before the response object.
        last = text.splitlines()[-1].strip()
        return json.loads(last)


async def run_verifier_process(cmd: Sequence[str], payload: bytes, timeout_s: float) -> VerifierResponse:
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(REPO_ROOT),
            start_new_session=True,
        )
    except OSError as exc:
        raise VerifierUnavailable(f"could not start verifier: {exc}") from exc

    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(payload), timeout=timeout_s)
    except asyncio.TimeoutError as exc:
        _kill(proc)
        await proc.wait()
        raise VerifierUnavailable(f"verifier timed out after {timeout_s:g}s") from exc
    except BaseException:
        _kill(proc)
        raise

    if proc.returncode != 0:
        raise VerifierUnavailable(f"verifier exited with status {proc.returncode}: {_tail(stderr)}")
    try:
        data = _parse_stdout(stdout)
    except ValueError as exc:
        raise VerifierUnavailable(f"verifier wrote unparsable output: {_tail(stdout)[:200]!r}") from exc
    if not isinstance(data, dict):
        raise VerifierUnavailable("verifier output is not a JSON object")
    try:
        return VerifierResponse.model_validate(data)
    except ValidationError as exc:
        raise VerifierUnavailable(f"verifier response failed validation ({exc.error_count()} errors)") from exc


async def verify_run(
    map_obj: Dict[str, Any],
    level_id: str,
    marble_id: str,
    inputs: str,
    claimed_steps: Optional[int] = None,
) -> VerifierResponse:
    """Replay `inputs` on `map_obj`; raise VerifierUnavailable when no verdict."""
    settings = get_settings()
    request = VerifierRequest(
        map=map_obj, levelId=level_id, marbleId=marble_id, inputs=inputs, claimedSteps=claimed_steps,
    )
    payload = json.dumps(request.model_dump(exclude_none=True), separators=(",", ":")).encode("utf-8")
    async with _semaphore(settings.verifier_concurrency):
        try:
            return await run_verifier_process(settings.verifier_cmd, payload, settings.verifier_timeout_s)
        except VerifierUnavailable as exc:
            logger.warning("Ghost verifier unavailable for %s: %s", level_id, exc)
            raise
