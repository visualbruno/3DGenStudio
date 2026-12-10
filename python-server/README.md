# 3D Gen Studio — Mesh Tools (Python service)

A small FastAPI service for CPU/GPU-heavy mesh operations implemented in Python.
The Node backend (`server.js`) proxies browser requests here, exactly like it
proxies to ComfyUI — so this service can run on the same machine or a different
host/port, configured under **Settings → Mesh Tools (Python) server**.

```
Browser ──POST /api/meshes/auto-uv──▶ Node (server.js) ──POST /meshes/auto-uv──▶ Python (this service)
                                          ◀── processed GLB ──────────────────────┘
```

## Endpoints

| Method | Path                 | Purpose                              |
| ------ | -------------------- | ------------------------------------ |
| GET    | `/health`            | Readiness probe                      |
| POST   | `/meshes/auto-uv`    | Auto UV unwrap                       |
| POST   | `/meshes/auto-retopo`| Auto retopology                      |

Both mesh endpoints take `multipart/form-data`:

- `meshFile` — the mesh (GLB/OBJ/PLY/STL)
- `options` — JSON string of operation options (optional)
- `format` — output format, default `glb` (optional)

They respond with the processed mesh as a binary body and stats in headers:
`X-Vertex-Count`, `X-Face-Count`, `X-Has-Uv`.

Interactive API docs at `http://<host>:<port>/docs`.

## Run

```bat
run.bat
```

First run creates `.venv`, installs `requirements.txt`, and serves on
`0.0.0.0:8200`.

### GPU acceleration (NVIDIA)

On first setup `run.bat` runs `detect_cuda.py`: if an NVIDIA GPU is present it
installs `requirements-nvidia.txt` (NVIDIA Warp) plus the `cupy-cudaXXx` wheel
matching the CUDA version reported by `nvidia-smi` (e.g. CUDA 13.x → `cupy-cuda13x`).
These accelerate the Auto Retopo **watertight-shell** (CuPy) and **surface-projection**
(Warp) stages; the **remesh** stage has no GPU port and always runs on the CPU.
Both are auto-detected at runtime, so the service falls back to CPU when they are
absent. Two setup env vars:

| Variable                   | Effect                                              |
| -------------------------- | --------------------------------------------------- |
| `MESHTOOLS_SKIP_GPU=1`     | Skip GPU detection/install (CPU-only setup)         |
| `MESHTOOLS_CUPY_PACKAGE`   | Force a specific CuPy wheel, e.g. `cupy-cuda12x`     |

To add GPU support to an existing `.venv`, activate it and run
`pip install -r requirements-nvidia.txt` then `pip install cupy-cuda13x` (match
your CUDA major).

### Quad remesher (Auto Retopo → Quad-dominant)

Quad-dominant output comes from [AutoRemesher](https://github.com/huxingyi/autoremesher)
(MIT), run as a native executable, `bin/<platform>/autoremesher_cli` (`win-x64`,
`linux-x64`, `linux-arm64`, `mac-arm64`, `mac-x64`). The desktop installers
ship it; CI builds it per platform before packaging. From source, `run.bat` /
`run.sh` build it on start when it is missing and CMake plus a C++17 compiler
are on the machine:

| Platform | Needs | Build by hand |
| --- | --- | --- |
| Windows | CMake + Visual Studio 2019/2022 (or Build Tools) with C++ | `native\autoremesher\build.bat` |
| Linux | `cmake g++` (apt) / `cmake gcc-c++` (dnf) | `native/autoremesher/build.sh` |
| macOS | Xcode Command Line Tools + `brew install cmake` | `native/autoremesher/build.sh` |

The build downloads the pinned upstream source (hash-checked; pass
`-DAUTOREMESHER_SOURCE_DIR=<checkout>` to build offline) and needs no TBB or Qt:
`native/autoremesher/tbb_shim/` stands in for the two TBB calls the core makes.
`python -I native/autoremesher/smoke_test.py` checks a build. Without the
binary, Quad-dominant keeps the triangle result and the stats say why.
`AUTOREMESHER_BIN` points the service at a binary elsewhere; `AR_THREADS` caps
its worker threads.

On a bare Linux install, pymeshlab (the triangle remesher) also needs
`libopengl0` (`sudo apt install libopengl0`); without it Auto Retopo fails with
`'MeshSet' object has no attribute 'meshing_isotropic_explicit_remeshing'`.

Override host/port etc. with env vars:

| Variable                   | Default                  |
| -------------------------- | ------------------------ |
| `MESHTOOLS_HOST`           | `0.0.0.0`                |
| `MESHTOOLS_PORT`           | `8200`                   |
| `MESHTOOLS_ALLOWED_ORIGINS`| dev origins              |
| `MESHTOOLS_MAX_UPLOAD_BYTES`| `536870912` (512 MB)    |
| `MESHTOOLS_WORK_DIR`       | OS temp / scratch folder |

## Pipelines

The two operations are backed by the bundled packages:

- `app/services/autouv/`     — the AutoUV unwrapper (`autouv.unwrap`)
- `app/services/autoretopo/` — the Auto-Retopo pipeline (`autoretopo.AutoRetopo`)

The thin bridges that the routes call:

- `app/services/auto_uv.py` → `run_auto_uv(mesh, options)` → `(trimesh, stats)`
- `app/services/auto_retopo.py` → `run_auto_retopo(mesh, options)` → `(trimesh, stats)`

Each receives a loaded `trimesh.Trimesh` and parsed options, and returns the
processed mesh plus a stats dict. Serialization, uploads, and error handling are
done in `app/routes/meshes.py`; the stats dict is returned to the browser in the
`X-Stats` response header. Every pipeline parameter is exposed in `app/schemas.py`
(`AutoUvOptions` / `AutoRetopoOptions`), which mirror `autouv.unwrap()` and
`autoretopo.RetopoConfig` 1:1.

## Layout

```
python-server/
├── main.py                  # FastAPI app + CORS + router wiring
├── requirements.txt
├── run.bat
└── app/
    ├── config.py            # host/port/limits from env vars
    ├── schemas.py           # option + stats models
    ├── meshio.py            # trimesh load/export/stats
    ├── routes/
    │   ├── health.py
    │   └── meshes.py        # /meshes/auto-uv, /meshes/auto-retopo
    └── services/
        ├── auto_uv.py       # bridge -> autouv.unwrap
        ├── auto_retopo.py   # bridge -> autoretopo.AutoRetopo
        ├── autouv/          # bundled AutoUV package
        └── autoretopo/      # bundled Auto-Retopo package
```
