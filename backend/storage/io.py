# Storage I/O Helpers
import asyncio
import functools
import threading
import weakref
from concurrent.futures import ThreadPoolExecutor

from .stores import get_storage

_executor = None
_executor_lock = threading.Lock()


def _get_executor() -> ThreadPoolExecutor:
    # Created lazily (and again after shutdown_executor) so a restarted app or
    # a second TestClient lifespan in the same process keeps working.
    global _executor
    with _executor_lock:
        if _executor is None:
            # GCS handles high concurrency well
            _executor = ThreadPoolExecutor(max_workers=20, thread_name_prefix="storage-io")
        return _executor


class _LoopLocalLock:
    """An asyncio.Lock per running event loop.

    Behaves exactly like one `asyncio.Lock` in a server (one loop), but never
    raises "bound to a different event loop" when tests drive the app from
    several loops. It serialises coroutines within ONE process only; it is not
    a cross-instance lock.
    """

    def __init__(self) -> None:
        self._locks = weakref.WeakKeyDictionary()
        self._guard = threading.Lock()

    def _lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        with self._guard:
            lock = self._locks.get(loop)
            if lock is None:
                lock = asyncio.Lock()
                self._locks[loop] = lock
            return lock

    async def __aenter__(self):
        await self._lock().acquire()
        return None

    async def __aexit__(self, exc_type, exc, tb):
        self._lock().release()
        return False

    def locked(self) -> bool:
        return self._lock().locked()


INDEX_LOCK = _LoopLocalLock()  # Prevents race conditions during index writes


async def run_io(func, *args, **kwargs):
    """Runs blocking storage I/O in a thread pool"""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_get_executor(), functools.partial(func, *args, **kwargs))


def _read_json_sync(blob_path):
    """Read JSON from storage synchronously ([] when missing, as before)."""
    data = get_storage().read_json(blob_path)
    return [] if data is None else data


def _write_json_sync(blob_path, data):
    """Write JSON to storage synchronously"""
    get_storage().write_json(blob_path, data)


async def save_metadata(item_id: str, meta: dict, item_type: str = "shader"):
    """Save metadata to the appropriate index file."""
    from .config import STORAGE_MAP
    config = STORAGE_MAP.get(item_type, STORAGE_MAP["default"])
    index_path = config["index"]

    def _update():
        idx = _read_json_sync(index_path)
        if not isinstance(idx, list):
            idx = []

        # Remove existing entry with same ID
        idx = [item for item in idx if item.get("id") != item_id]

        # Add new entry at beginning
        idx.insert(0, meta)
        _write_json_sync(index_path, idx)
        return idx

    return await run_io(_update)


def shutdown_executor():
    """Shutdown the thread pool executor"""
    global _executor
    with _executor_lock:
        if _executor is not None:
            _executor.shutdown()
            _executor = None
