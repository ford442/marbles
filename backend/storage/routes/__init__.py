# Routes Package
#
# Marbles routers import eagerly. The archived music/sequencer routers import
# lazily (legacy_routers() / attribute access) so a marbles-only deploy
# (ENABLE_LEGACY_MUSIC_API=0) does not need their extra dependencies
# (python-multipart) and never touches them.
import importlib

from .health import router as health_router
from .marbles import router as marbles_router
from .marbles_admin import router as marbles_admin_router

_LEGACY_ROUTERS = {
    "admin_router": ".admin",
    "songs_router": ".songs",
    "samples_router": ".samples",
    "music_router": ".music",
    "shaders_router": ".shaders",
    "storage_router": ".storage",
}


def legacy_routers():
    """The archived music API routers, imported on demand."""
    return [importlib.import_module(mod, __name__).router for mod in _LEGACY_ROUTERS.values()]


def __getattr__(name):
    if name in _LEGACY_ROUTERS:
        return importlib.import_module(_LEGACY_ROUTERS[name], __name__).router
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "health_router",
    "marbles_router",
    "marbles_admin_router",
    "legacy_routers",
    *_LEGACY_ROUTERS,
]
