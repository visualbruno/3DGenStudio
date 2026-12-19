"""Runtime configuration for the mesh-processing service.

All values can be overridden with environment variables so the service can run
on a different machine/port than the Node backend — mirroring how ComfyUI is
configured in the main app.
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    try:
        return int(raw) if raw is not None and raw != "" else default
    except ValueError:
        return default


# Network — uvicorn binds here. 0.0.0.0 makes the service reachable from the
# machine running Node when they are different hosts.
HOST: str = os.environ.get("MESHTOOLS_HOST", "0.0.0.0")
PORT: int = _env_int("MESHTOOLS_PORT", 8200)

# CORS — the Node backend calls this service server-to-server, so the browser
# origin is not strictly required. We still allow the dev origins for the rare
# case of calling the service directly during debugging.
ALLOWED_ORIGINS: list[str] = [
    o.strip()
    for o in os.environ.get(
        "MESHTOOLS_ALLOWED_ORIGINS",
        "http://localhost:5173,http://localhost:3001",
    ).split(",")
    if o.strip()
]

# Upload guard rails.
MAX_UPLOAD_BYTES: int = _env_int("MESHTOOLS_MAX_UPLOAD_BYTES", 512 * 1024 * 1024)

# GLB -> FBX conversion (headless Blender subprocess). Generous default: bpy
# import alone takes seconds and heavy scenes bake many animation takes.
CONVERT_TIMEOUT_S: int = _env_int("MESHTOOLS_CONVERT_TIMEOUT", 600)

# Thumbnail render (headless Blender subprocess). Shorter than convert: a single
# low-sample Cycles-CPU render of one frame after the bpy import (~seconds).
THUMBNAIL_TIMEOUT_S: int = _env_int("MESHTOOLS_THUMBNAIL_TIMEOUT", 180)

# Beauty renders for "Model with AI" (headless Blender, Cycles): up to four
# path-traced shots; seconds on a GPU, a minute or more on the CPU.
BEAUTY_TIMEOUT_S: int = _env_int("MESHTOOLS_BEAUTY_TIMEOUT", 300)

# Blender scripts of "Model with AI" (the `script` op): the AI's own bpy code,
# one run at a time. Heavy geometry-node or modifier scripts take minutes.
SCRIPT_TIMEOUT_S: int = _env_int("MESHTOOLS_SCRIPT_TIMEOUT", 300)

# High-to-low texture bake (headless Blender subprocess). The most generous of
# the three: a Cycles selected-to-active bake casts rays from every texel of the
# target atlas against the full-resolution source mesh, so cost scales with
# resolution x samples x high-poly density.
BAKE_TIMEOUT_S: int = _env_int("MESHTOOLS_BAKE_TIMEOUT", 1800)

# Scratch space for temp files when a tool needs real paths on disk
# (many mesh CLIs/libraries only accept file paths, not in-memory buffers).
WORK_DIR: Path = Path(
    os.environ.get("MESHTOOLS_WORK_DIR", str(Path(tempfile.gettempdir()) / "3dgenstudio-meshtools"))
)
WORK_DIR.mkdir(parents=True, exist_ok=True)
