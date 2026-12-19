"""Blender scripts for "Model with AI" - subprocess driver for app/tools/script_worker.py.

Like mesh_beauty.py: a job directory per run, the venv's own interpreter, one
run at a time. The script is the AI's code, so it runs in a fresh process with
the job directory as its working folder, a hard time limit, and an environment
without the variables that look like secrets. That is containment, not a
sandbox: Python cannot be sandboxed. The real gate is upstream - the Node route
runs scripts only when the user allowed them, for loopback callers.
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from uuid import uuid4

from ..config import SCRIPT_TIMEOUT_S, WORK_DIR

SENTINEL = "GENSTUDIO_EVT "  # keep in sync with app/tools/script_worker.py

_WORKER = Path(__file__).resolve().parents[1] / "tools" / "script_worker.py"
_SECRET_NAME = re.compile(r"KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH", re.IGNORECASE)

_run_lock = threading.Semaphore(1)


def _script_env() -> dict:
    env = {k: v for k, v in os.environ.items() if not _SECRET_NAME.search(k)}
    env.update({"PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"})
    return env


def run_script(code: str, params: dict, *, param_names: list | None = None, inputs: list | None = None,
               max_triangles: int, max_objects: int, emit=None) -> dict:
    """Run `code` in headless Blender. Returns the worker's result:
    {ok: true, groups: [{name, object, material, vertices, triangles,
    positions_b64, indices_b64}], triangles, log, seconds, blender} or
    {ok: false, error, line, log} for an error in the script itself.
    Raises for failures of the machinery (timeout, crash)."""
    job_dir = WORK_DIR / f"script-{uuid4().hex}"
    out_dir = job_dir / "out"
    out_dir.mkdir(parents=True)
    try:
        script_path = job_dir / "script.py"
        script_path.write_text(code, encoding="utf-8")
        opt_path = job_dir / "options.json"
        inputs_path = job_dir / "inputs.json"
        inputs_path.write_text(json.dumps(inputs or []), encoding="utf-8")
        opt_path.write_text(json.dumps({"params": params, "param_names": param_names or list(params),
                                        "inputs": str(inputs_path), "max_triangles": max_triangles,
                                        "max_objects": max_objects}), encoding="utf-8")
        if emit:
            emit("queued", 0.02, "Waiting for Blender")
        with _run_lock:
            result = _run_worker(script_path, opt_path, out_dir, emit)
        if not result.get("ok"):
            return {k: result.get(k) for k in ("ok", "error", "line", "log")}
        data = (out_dir / "geometry.bin").read_bytes()
        groups = []
        for g in result.get("groups") or []:
            start = g["offset"]
            pos_bytes = g["vertices"] * 3 * 4
            ind_bytes = g["triangles"] * 3 * 4
            groups.append({
                **{k: g[k] for k in ("name", "object", "material", "vertices", "triangles")},
                "positions_b64": base64.b64encode(data[start:start + pos_bytes]).decode("ascii"),
                "indices_b64": base64.b64encode(data[start + pos_bytes:start + pos_bytes + ind_bytes]).decode("ascii"),
            })
        return {"ok": True, "groups": groups, "triangles": result.get("triangles"), "log": result.get("log") or "",
                "seconds": result.get("seconds"), "blender": result.get("blender")}
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)


def _run_worker(script_path: Path, opt_path: Path, out_dir: Path, emit) -> dict:
    proc = subprocess.Popen(
        [sys.executable, str(_WORKER), "--script", str(script_path), "--options", str(opt_path),
         "--output-dir", out_dir.resolve().as_posix()],
        cwd=str(out_dir),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=_script_env(),
    )

    timed_out = threading.Event()

    def _expire():
        timed_out.set()
        proc.kill()

    watchdog = threading.Timer(SCRIPT_TIMEOUT_S, _expire)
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
            elif event.get("type") == "progress" and emit:
                emit(event.get("stage") or "running", event.get("frac") or 0, event.get("message") or "")
        code = proc.wait()
    finally:
        watchdog.cancel()
        if proc.poll() is None:
            proc.kill()

    if timed_out.is_set():
        limit = f"{SCRIPT_TIMEOUT_S // 60} minutes" if SCRIPT_TIMEOUT_S >= 120 else f"{SCRIPT_TIMEOUT_S} s"
        return {"ok": False, "line": None, "log": "",
                "error": f"the script ran over {limit} and was stopped (an endless loop, or too much geometry)"}
    if result is None:
        detail = f" Last output: {' | '.join(tail)}" if tail else ""
        raise RuntimeError(f"Blender exited (code {code}) without a result.{detail}")
    return result
