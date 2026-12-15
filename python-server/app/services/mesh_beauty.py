"""Beauty renders - subprocess driver for app/tools/beauty_worker.py.

Like mesh_thumbnail.py: provisions a job directory, spawns the worker with the
venv's own interpreter, and returns the PNG bytes. bpy stays out of this
process (not thread-safe, ~1 GB once imported, a Blender crash must not take
the API down), and renders run one at a time.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from uuid import uuid4

from ..config import BEAUTY_TIMEOUT_S, WORK_DIR

SENTINEL = "GENSTUDIO_EVT "  # keep in sync with app/tools/beauty_worker.py

_WORKER = Path(__file__).resolve().parents[1] / "tools" / "beauty_worker.py"

_render_lock = threading.Semaphore(1)


def render_beauty(glb_bytes: bytes, options: dict) -> dict:
    """Render the shots in `options` (see BeautyOptions). Returns
    {images: [png bytes per camera], device, seconds}; raises on failure."""
    job_dir = WORK_DIR / f"beauty-{uuid4().hex}"
    job_dir.mkdir(parents=True)
    try:
        in_path = job_dir / "input.glb"
        in_path.write_bytes(glb_bytes)
        opt_path = job_dir / "options.json"
        opt_path.write_text(json.dumps(options), encoding="utf-8")
        out_dir = job_dir / "out"
        out_dir.mkdir()

        with _render_lock:
            result = _run_worker(in_path, opt_path, out_dir)

        if not result.get("ok"):
            raise RuntimeError(result.get("error") or "Beauty render failed.")
        images = []
        for i in range(len(options.get("cameras") or [])):
            path = out_dir / f"shot_{i}.png"
            if not path.exists():
                raise RuntimeError(f"The beauty worker produced no image for shot {i + 1}.")
            images.append(path.read_bytes())
        return {"images": images, "device": result.get("device"), "seconds": result.get("seconds")}
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)


def _run_worker(in_path: Path, opt_path: Path, out_dir: Path) -> dict:
    proc = subprocess.Popen(
        [
            sys.executable,
            str(_WORKER),
            "--input", str(in_path),
            "--options", str(opt_path),
            # Absolute and with forward slashes: Blender resolves a relative
            # render path against the (absent) .blend file, not the cwd.
            "--output-dir", out_dir.resolve().as_posix(),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"},
    )

    timed_out = threading.Event()

    def _expire():
        timed_out.set()
        proc.kill()

    watchdog = threading.Timer(BEAUTY_TIMEOUT_S, _expire)
    watchdog.daemon = True
    watchdog.start()

    result: dict | None = None
    tail: list[str] = []
    try:
        for line in proc.stdout:
            if not line.startswith(SENTINEL):
                stripped = line.strip()
                if stripped:
                    tail.append(stripped)
                    del tail[:-8]
                continue
            try:
                event = json.loads(line[len(SENTINEL):])
            except json.JSONDecodeError:
                continue
            if event.get("type") == "result":
                result = event
        code = proc.wait()
    finally:
        watchdog.cancel()
        if proc.poll() is None:
            proc.kill()

    if timed_out.is_set():
        raise RuntimeError(f"The beauty render timed out after {BEAUTY_TIMEOUT_S}s (fewer cameras, a smaller size or fewer samples render faster).")
    if result is None:
        detail = f" Last output: {' | '.join(tail)}" if tail else ""
        raise RuntimeError(f"The beauty worker exited (code {code}) without a result.{detail}")
    return result
