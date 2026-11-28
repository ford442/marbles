# Main FastAPI Application
import uvicorn
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .config import ALLOWED_ORIGINS, ENABLE_LEGACY_MUSIC_API, get_settings
from .io import shutdown_executor
from .routes import (
    health_router,
    legacy_routers,
    marbles_admin_router,
    marbles_router,
)
from .stores import get_storage


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan handler - validate settings, select storage."""
    settings = get_settings()  # raises on invalid env (rate limits, MARBLES_STORAGE, ...)
    store = get_storage()  # prints the "--- STORAGE: ... ---" line
    if store.kind == "gcs":
        try:
            store.bucket
            print(f"--- GCS CONNECTED: {settings.bucket_name} ---")
        except Exception as e:
            print(f"!!! GCS CONNECTION FAILED: {e}")
    if not settings.admin_token:
        print("--- MARBLES ADMIN API DISABLED (MARBLES_ADMIN_TOKEN unset) ---")
    yield
    shutdown_executor()


# Create FastAPI app
app = FastAPI(
    lifespan=lifespan,
    title="Marbles Storage API",
    description="Marbles 3D cloud progress, verified runs, leaderboards, workshop and seasons. "
    "Legacy music/sequencer routes are optional (ENABLE_LEGACY_MUSIC_API).",
)

# --- CORS ---
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,  # Uses the list from config
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- REGISTER ROUTERS ---
# Health & Home
app.include_router(health_router)

# Marbles game cloud API (primary product surface)
app.include_router(marbles_router)
app.include_router(marbles_admin_router)

if ENABLE_LEGACY_MUSIC_API:
    # Archived sequencer / music tool routes (need GCS + python-multipart)
    for legacy_router in legacy_routers():
        app.include_router(legacy_router)


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=7860)
