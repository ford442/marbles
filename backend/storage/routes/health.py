# Health Check Routes
from fastapi import APIRouter
from ..services.index import health_check
from ..stores import get_storage

router = APIRouter()


@router.get("/")
def home():
    store = get_storage()
    provider = "Google Cloud Storage" if store.kind == "gcs" else "Memory (MARBLES_STORAGE=memory)"
    return {"status": "online", "provider": provider}


@router.get("/api/health")
async def health():
    """Returns storage manager status and index counts."""
    status = await health_check()
    return {"status": "online", "storage": status}
