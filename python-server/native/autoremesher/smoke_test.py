"""Smoke test for a freshly built autoremesher_cli: remesh a sphere, check quads.

    python smoke_test.py [path/to/autoremesher_cli]

Standard library only, so it runs on a CI runner or a fresh checkout before any
venv exists. With no argument it looks in python-server/bin/<platform>/, the
folder the service reads (see app/services/autoretopo/quadremesh.py). Exit code
0 = the binary starts, remeshes and returns a closed, quad-dominant mesh.
"""
from __future__ import annotations

import math
import os
import platform
import struct
import subprocess
import sys
import tempfile


def platform_tag() -> str:
    system = {"win32": "win", "darwin": "mac"}.get(sys.platform, "linux")
    machine = platform.machine().lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "x64" if machine in ("amd64", "x86_64", "x64") else machine
    return f"{system}-{arch}"


def uv_sphere(rings=48, segments=96):
    verts = [(0.0, 0.0, 1.0)]
    for i in range(1, rings):
        theta = math.pi * i / rings
        for j in range(segments):
            phi = 2 * math.pi * j / segments
            verts.append((math.sin(theta) * math.cos(phi), math.sin(theta) * math.sin(phi), math.cos(theta)))
    verts.append((0.0, 0.0, -1.0))
    bottom = len(verts) - 1

    def ring(i, j):
        return 1 + (i - 1) * segments + (j % segments)

    tris = []
    for j in range(segments):
        tris.append((0, ring(1, j), ring(1, j + 1)))
        tris.append((bottom, ring(rings - 1, j + 1), ring(rings - 1, j)))
    for i in range(1, rings - 1):
        for j in range(segments):
            a, b, c, d = ring(i, j), ring(i, j + 1), ring(i + 1, j), ring(i + 1, j + 1)
            tris.append((a, c, b))
            tris.append((b, c, d))
    return verts, tris


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    exe_name = "autoremesher_cli" + (".exe" if sys.platform == "win32" else "")
    exe = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, "..", "..", "bin", platform_tag(), exe_name)
    exe = os.path.abspath(exe)
    if not os.path.isfile(exe):
        print(f"FAIL: {exe} not found")
        return 1

    version = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=60)
    print(version.stdout.strip() or version.stderr.strip())
    if version.returncode != 0:
        print(f"FAIL: --version exited {version.returncode}")
        return 1

    verts, tris = uv_sphere()
    with tempfile.TemporaryDirectory() as work:
        src, dst = os.path.join(work, "in.arm"), os.path.join(work, "out.arq")
        with open(src, "wb") as f:
            f.write(b"ARM1" + struct.pack("<II", len(verts), len(tris)))
            for v in verts:
                f.write(struct.pack("<3d", *v))
            for t in tris:
                f.write(struct.pack("<3I", *t))
        run = subprocess.run([exe, "--input", src, "--output", dst, "--target-quads", "1500"],
                             capture_output=True, text=True, timeout=600)
        result = [line for line in run.stdout.splitlines() if line.startswith(("RESULT", "ERROR"))]
        print("\n".join(result))
        if run.returncode != 0:
            print(f"FAIL: remesh exited {run.returncode}")
            return 1
        with open(dst, "rb") as f:
            data = f.read()
    if data[:4] != b"ARQ1":
        print("FAIL: bad output header")
        return 1
    nv, npoly, nidx = struct.unpack_from("<3I", data, 4)
    off = 16 + nv * 24
    sides = struct.unpack_from(f"<{npoly}I", data, off)
    idx = struct.unpack_from(f"<{nidx}I", data, off + npoly * 4)
    edges = {}
    k = 0
    for s in sides:
        poly = idx[k:k + s]
        k += s
        for i in range(s):
            e = tuple(sorted((poly[i], poly[(i + 1) % s])))
            edges[e] = edges.get(e, 0) + 1
    quads = sum(1 for s in sides if s == 4)
    open_edges = sum(1 for c in edges.values() if c == 1)
    pct = 100.0 * quads / max(npoly, 1)
    print(f"{npoly} polygons, {pct:.1f}% quads, {open_edges} open edges")
    if npoly < 300 or pct < 90.0 or open_edges > 0:
        print("FAIL: expected a closed, quad-dominant sphere")
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
