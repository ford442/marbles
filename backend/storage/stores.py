"""Key/value object storage used by the Marbles services.

`Storage` is the small interface every service goes through: read/write JSON
and text by key, exists, delete and list keys by prefix. Keys look like GCS
object names (`marbles/runs/<id>.json`).

- `GCSStorage`: a Google Cloud Storage bucket (production).
- `MemoryStorage`: a process-local dict (local dev, tests). Data is lost on
  restart and is not shared between processes.

`get_storage()` picks one from `MARBLES_STORAGE=gcs|memory` (default `gcs`
when `GCP_BUCKET_NAME` is set, else `memory`) on first use and logs the choice.
Methods are blocking; call them through `io.run_io` from async code.
"""
from __future__ import annotations

import json
import threading
from abc import ABC, abstractmethod
from typing import Any, Dict, List, Optional, Tuple

from .config import Settings, get_settings

JSON_CONTENT_TYPE = "application/json"
TEXT_CONTENT_TYPE = "text/plain; charset=utf-8"


class Storage(ABC):
    kind: str = "abstract"

    @abstractmethod
    def read_text(self, key: str) -> Optional[str]:
        """Return the object's text, or None when it does not exist."""

    @abstractmethod
    def write_text(self, key: str, text: str, content_type: str = TEXT_CONTENT_TYPE) -> None:
        """Create or overwrite an object."""

    @abstractmethod
    def exists(self, key: str) -> bool:
        ...

    @abstractmethod
    def delete(self, key: str) -> bool:
        """Delete an object; False when it did not exist."""

    @abstractmethod
    def list_keys(self, prefix: str) -> List[str]:
        """All keys starting with `prefix` (recursive), sorted."""

    def read_json(self, key: str) -> Any:
        text = self.read_text(key)
        if text is None:
            return None
        return json.loads(text)

    def write_json(self, key: str, data: Any) -> None:
        self.write_text(key, json.dumps(data, separators=(",", ":")), content_type=JSON_CONTENT_TYPE)

    def describe(self) -> str:
        return self.kind


class MemoryStorage(Storage):
    kind = "memory"

    def __init__(self) -> None:
        self._objects: Dict[str, Tuple[str, str]] = {}
        self._lock = threading.Lock()

    def read_text(self, key: str) -> Optional[str]:
        with self._lock:
            entry = self._objects.get(key)
        return entry[0] if entry else None

    def write_text(self, key: str, text: str, content_type: str = TEXT_CONTENT_TYPE) -> None:
        if not isinstance(text, str):
            raise TypeError("MemoryStorage.write_text expects str")
        with self._lock:
            self._objects[key] = (text, content_type)

    def exists(self, key: str) -> bool:
        with self._lock:
            return key in self._objects

    def delete(self, key: str) -> bool:
        with self._lock:
            return self._objects.pop(key, None) is not None

    def list_keys(self, prefix: str) -> List[str]:
        with self._lock:
            return sorted(k for k in self._objects if k.startswith(prefix))

    def content_type(self, key: str) -> Optional[str]:
        with self._lock:
            entry = self._objects.get(key)
        return entry[1] if entry else None


class GCSStorage(Storage):
    kind = "gcs"

    def __init__(self, bucket_name: str, bucket: Any = None) -> None:
        self.bucket_name = bucket_name
        self._bucket = bucket

    @property
    def bucket(self):
        if self._bucket is None:
            from .client import get_bucket
            self._bucket = get_bucket(self.bucket_name)
        return self._bucket

    @staticmethod
    def _not_found():
        from google.api_core.exceptions import NotFound
        return NotFound

    def read_text(self, key: str) -> Optional[str]:
        try:
            return self.bucket.blob(key).download_as_text()
        except self._not_found():
            return None

    def write_text(self, key: str, text: str, content_type: str = TEXT_CONTENT_TYPE) -> None:
        self.bucket.blob(key).upload_from_string(text, content_type=content_type)

    def exists(self, key: str) -> bool:
        return bool(self.bucket.blob(key).exists())

    def delete(self, key: str) -> bool:
        try:
            self.bucket.blob(key).delete()
            return True
        except self._not_found():
            return False

    def list_keys(self, prefix: str) -> List[str]:
        return sorted(b.name for b in self.bucket.list_blobs(prefix=prefix))

    def describe(self) -> str:
        return f"gcs bucket={self.bucket_name}"


_storage: Optional[Storage] = None
_storage_lock = threading.Lock()


def create_storage(settings: Settings) -> Storage:
    if settings.storage_mode == "memory":
        return MemoryStorage()
    return GCSStorage(settings.bucket_name or "")


def get_storage() -> Storage:
    global _storage
    if _storage is None:
        with _storage_lock:
            if _storage is None:
                _storage = create_storage(get_settings())
                if _storage.kind == "memory":
                    print("--- STORAGE: memory (MARBLES_STORAGE=memory; data is lost on restart) ---")
                else:
                    print(f"--- STORAGE: {_storage.describe()} ---")
    return _storage


def set_storage(storage: Optional[Storage]) -> None:
    """Swap the active storage (tests). None re-selects from env on next use."""
    global _storage
    with _storage_lock:
        _storage = storage
