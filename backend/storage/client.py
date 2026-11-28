# GCS Client Initialization
#
# google-cloud-storage is imported lazily so the API (MARBLES_STORAGE=memory)
# imports and runs without GCP packages or credentials.
import json
import threading
from typing import Dict, Optional

from .config import BUCKET_NAME, CREDENTIALS_JSON

_lock = threading.Lock()
_buckets: Dict[str, object] = {}

# Global client (created on first use)
gcs_client = None


def get_gcs_client():
    """Initializes the GCS Client from environment variable string or file"""
    from google.cloud import storage

    if CREDENTIALS_JSON:
        from google.oauth2 import service_account

        # Load credentials from the JSON string stored in secrets
        cred_info = json.loads(CREDENTIALS_JSON)
        creds = service_account.Credentials.from_service_account_info(
            cred_info)
        return storage.Client(credentials=creds)
    else:
        # Fallback to standard environment variable lookups (local dev)
        return storage.Client()


def get_bucket(bucket_name: Optional[str] = None):
    """Return the (cached) GCS bucket, creating the client on first use."""
    global gcs_client
    name = bucket_name or BUCKET_NAME
    if not name:
        raise RuntimeError("GCS is not configured: set GCP_BUCKET_NAME (or use MARBLES_STORAGE=memory)")
    with _lock:
        bucket_obj = _buckets.get(name)
        if bucket_obj is None:
            if gcs_client is None:
                gcs_client = get_gcs_client()
            bucket_obj = gcs_client.bucket(name)
            _buckets[name] = bucket_obj
        return bucket_obj


class _LazyBucket:
    """Stand-in for the module-level `bucket` the legacy music routes import.

    Resolves the real bucket on first attribute access, so importing a route
    module never needs credentials; using one without GCS raises RuntimeError.
    """

    def __getattr__(self, name):
        return getattr(get_bucket(), name)

    def __repr__(self) -> str:
        return f"<lazy GCS bucket {BUCKET_NAME or '(unset)'}>"


bucket = _LazyBucket()
