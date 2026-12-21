"""Mesh-processing endpoints: Auto UV, Auto Retopo, Repair and FBX Convert.

Contract (shared by all routes):
  Request  : multipart/form-data
               - meshFile : the mesh to process (GLB/OBJ/PLY/STL)
               - options  : JSON string of the operation options (optional)
               - format   : desired output format, default "glb" (optional)
  Response : text/event-stream (Server-Sent Events). Each event is a `data:` line
             with a JSON object:
               {"type":"progress","stage":"remesh","frac":0.58,"message":"…"}
               {"type":"done","format":"glb","mesh_b64":"…","stats":{…},"preview_b64":…}
               {"type":"error","detail":"…"}

The heavy work runs in a worker thread; its progress callback pushes events onto
a queue that the streaming generator drains. The final mesh is delivered base64
in the terminal `done` event (these meshes are low-poly, so the overhead is
negligible) along with stats and an optional preview image.
"""
from __future__ import annotations

import base64
import json

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from pydantic import ValidationError

from ..config import MAX_UPLOAD_BYTES
from ..meshio import (export_mesh, load_mesh, load_mesh_vertex_normals, load_scene,
                      mesh_stats, scene_to_mesh)
from ..schemas import (AutoRetopoOptions, AutoUvOptions, BakeOptions, BeautyOptions, CollisionOptions,
                       ConvertOptions, FitOptions, FlattenOptions, HiddenFaceOptions, ImpostorOptions,
                       InspectOptions, RepairOptions, ScriptRequest, SegmentOptions, ShapeSkeletonOptions)
from ..services.assembly_fit import run_fit
from ..services.auto_retopo import run_auto_retopo
from ..services.auto_uv import run_auto_uv
from ..services.hidden_faces import run_hidden_faces
from ..services.bake import run_bake, run_flatten
from ..services.collision import run_collision
# The impostor baker lives under treegen only because that is where it was
# first needed; it takes a plain Scene and knows nothing about trees.
from ..services.treegen.impostor import bake_impostor
from ..services.convert_fbx import run_convert_fbx
from ..services.inspect import run_inspect
from ..services.mesh_beauty import render_beauty
from ..services.mesh_script import run_script
from ..services.mesh_thumbnail import render_mesh_thumbnail
from ..services.repair import run_repair
from ..services.segment import run_segment
from ..services.shape_skeleton import run_shape_skeleton
from ..services.uv_report import run_uv_report
from .streaming import stream_payload

router = APIRouter(prefix="/meshes", tags=["meshes"])


def _parse_options(raw: str | None, model):
    try:
        data = json.loads(raw) if raw else {}
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid options JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="options must be a JSON object.")
    try:
        return model(**data)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors()) from exc


async def _read_upload(mesh_file: UploadFile) -> bytes:
    data = await mesh_file.read()
    if not data:
        raise HTTPException(status_code=400, detail="meshFile is empty.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="meshFile exceeds the maximum allowed size.")
    return data


def _envelope(mesh, fmt: str, tool_stats: dict | None, preview_png: bytes | None) -> dict:
    fmt = (fmt or "glb").lstrip(".").lower()
    payload = export_mesh(mesh, fmt)
    stats = mesh_stats(mesh)
    return {
        "format": fmt,
        "mesh_b64": base64.b64encode(payload).decode("ascii"),
        "stats": {
            "vertex_count": stats.vertex_count,
            "face_count": stats.face_count,
            "has_uv": stats.has_uv,
            "tool": tool_stats,
        },
        "preview_b64": base64.b64encode(preview_png).decode("ascii") if preview_png else None,
    }


def _stream_tool(run_callable, fmt: str, label: str) -> StreamingResponse:
    """`stream_payload` for trimesh-based tools: `run_callable(emit)` returns
    (mesh, tool_stats, preview_png) and the envelope is built here.
    """
    def run(emit):
        mesh, tool_stats, preview = run_callable(emit)
        return _envelope(mesh, fmt, tool_stats, preview)

    return stream_payload(run, label)


async def _read_parts(parts: UploadFile | None, mesh):
    """Optional Smart Segmentation parts: one little-endian int32 per triangle,
    in the uploaded GLB's face order (the mesh editor sends both from the same
    geometry). None when absent."""
    if parts is None:
        return None
    import numpy as np
    raw = await parts.read()
    if len(raw) % 4:
        raise HTTPException(status_code=400, detail="parts must be int32 values")
    labels = np.frombuffer(raw, dtype="<i4").astype(np.int64)
    if len(labels) != len(mesh.faces):
        raise HTTPException(status_code=400, detail=(
            f"parts has {len(labels)} labels for {len(mesh.faces)} faces — "
            "the segmentation was made on a different mesh"))
    return labels


@router.post("/auto-uv")
async def auto_uv(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
    format: str = Form("glb"),
    parts: UploadFile | None = File(None),
) -> StreamingResponse:
    opts = _parse_options(options, AutoUvOptions)
    data = await _read_upload(meshFile)
    name = meshFile.filename or "mesh.glb"
    mesh = load_mesh(data, name)
    # Every part boundary becomes a seam the unwrap keeps.
    part_labels = await _read_parts(parts, mesh)
    # Auto UV preserves the shape, so it must preserve the shading: hand it the
    # normals the file actually carried (load_mesh drops them — see meshio).
    normals = load_mesh_vertex_normals(data, name)
    return _stream_tool(
        lambda emit: run_auto_uv(mesh, opts, progress=emit, source_normals=normals, parts=part_labels),
        format, "Auto UV")


@router.post("/uv-report")
async def uv_report(meshFile: UploadFile = File(...)) -> dict:
    """The mesh's CURRENT UV atlas, drawn and measured exactly like an Auto UV
    result (same renderer, same quality stats) — read-only, nothing is changed.

    Plain JSON, no SSE: it takes a second or two. `stats.has_uv` is False (and
    `preview_b64` null) for a mesh without UVs.
    """
    data = await _read_upload(meshFile)
    mesh = load_mesh(data, meshFile.filename or "mesh.glb")
    try:
        stats, png = await run_in_threadpool(run_uv_report, mesh)
    except Exception as exc:  # noqa: BLE001 — surface as a clean HTTP error
        raise HTTPException(status_code=500, detail=f"UV report failed: {exc}") from exc
    return {
        "stats": stats,
        "preview_b64": base64.b64encode(png).decode("ascii") if png else None,
    }


@router.post("/auto-retopo")
async def auto_retopo(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
    format: str = Form("glb"),
    parts: UploadFile | None = File(None),
) -> StreamingResponse:
    opts = _parse_options(options, AutoRetopoOptions)
    data = await _read_upload(meshFile)
    mesh = load_mesh(data, meshFile.filename or "mesh.glb")
    # per-part detail (options.part_weights) reads these
    part_labels = await _read_parts(parts, mesh)
    return _stream_tool(lambda emit: run_auto_retopo(mesh, opts, progress=emit, parts=part_labels),
                        format, "Auto Retopo")


@router.post("/repair")
async def repair(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
    format: str = Form("glb"),
) -> StreamingResponse:
    opts = _parse_options(options, RepairOptions)
    data = await _read_upload(meshFile)
    mesh = load_mesh(data, meshFile.filename or "mesh.glb")
    return _stream_tool(lambda emit: run_repair(mesh, opts, progress=emit), format, "Repair")


@router.post("/convert")
async def convert(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
    format: str = Form("fbx"),
) -> StreamingResponse:
    """GLB -> FBX engine export (headless Blender subprocess).

    Deliberately bypasses trimesh (`load_mesh`/`_envelope`): trimesh cannot
    write FBX and flattens skinned meshes, and this endpoint's whole point is
    preserving the skeleton + animation takes. The GLB bytes go to the worker
    untouched.
    """
    opts = _parse_options(options, ConvertOptions)
    data = await _read_upload(meshFile)
    if (format or "fbx").lstrip(".").lower() != "fbx":
        raise HTTPException(status_code=400, detail="Only 'fbx' output is supported by /meshes/convert.")

    def run(emit):
        fbx_bytes, tool_stats = run_convert_fbx(data, opts, progress=emit)
        return {
            "format": "fbx",
            "mesh_b64": base64.b64encode(fbx_bytes).decode("ascii"),
            "stats": {
                "vertex_count": tool_stats.get("vertices"),
                "face_count": None,
                "has_uv": bool(tool_stats.get("has_uv")),
                "tool": tool_stats,
            },
            "preview_b64": None,
        }

    return stream_payload(run, "Convert to FBX")


@router.post("/collision")
async def collision(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
    format: str = Form("glb"),
) -> StreamingResponse:
    """Generate a convex collision proxy (CoACD decomposition or a primitive).

    Returns a GLB *scene* — one node per hull — rather than a single mesh, so the
    parts stay separable for engines that key off per-hull names. That is why it
    builds its own envelope instead of going through `_stream_tool`, whose
    `mesh_stats` assumes one Trimesh.
    """
    opts = _parse_options(options, CollisionOptions)
    data = await _read_upload(meshFile)
    mesh = load_mesh(data, meshFile.filename or "mesh.glb")
    fmt = (format or "glb").lstrip(".").lower()

    def run(emit):
        scene, tool_stats = run_collision(mesh, opts, progress=emit)
        payload = scene.export(file_type=fmt)
        if not isinstance(payload, (bytes, bytearray)):
            payload = str(payload).encode("utf-8")
        return {
            "format": fmt,
            "mesh_b64": base64.b64encode(payload).decode("ascii"),
            "stats": {
                "vertex_count": tool_stats.get("vertices"),
                "face_count": tool_stats.get("faces"),
                "has_uv": False,
                "tool": tool_stats,
            },
            "preview_b64": None,
        }

    return stream_payload(run, "Collision")


@router.post("/bake")
async def bake(
    meshFile: UploadFile = File(...),
    sourceFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> StreamingResponse:
    """Bake the detail of a high-poly source onto a low-poly mesh's UVs.

    Two uploads, unlike every other route: `meshFile` is the low-poly bake target
    (it must carry UVs) and `sourceFile` is the high-poly it samples from —
    typically the pre-Retopo or pre-Optimize mesh.

    Returns images rather than geometry, so the terminal `done` event carries a
    `maps` dict of base64 PNGs instead of the usual `mesh_b64`.
    """
    opts = _parse_options(options, BakeOptions)
    low_bytes = await _read_upload(meshFile)
    source_bytes = await _read_upload(sourceFile)

    def run(emit):
        images, tool_stats = run_bake(low_bytes, source_bytes, opts, progress=emit)
        return {
            "format": "png",
            "maps": {name: base64.b64encode(data).decode("ascii") for name, data in images.items()},
            "stats": {"tool": tool_stats},
        }

    return stream_payload(run, "Bake")


@router.post("/flatten")
async def flatten(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> StreamingResponse:
    """Bake a PBR mesh's lit look into one albedo texture (mobile export).

    One upload: the mesh itself, carrying its packed atlas as an extra UV set.
    Returns images, like /bake — the terminal `done` event carries `maps`
    ({"albedo": base64 PNG}) and the client applies it to its own geometry,
    which is how rigs, clips and morphs survive untouched.
    """
    opts = _parse_options(options, FlattenOptions)
    mesh_bytes = await _read_upload(meshFile)

    def run(emit):
        images, tool_stats = run_flatten(mesh_bytes, opts, progress=emit)
        return {
            "format": "png",
            "maps": {name: base64.b64encode(data).decode("ascii") for name, data in images.items()},
            "stats": {"tool": tool_stats},
        }

    return stream_payload(run, "Flatten")


@router.post("/fit")
async def fit(
    meshFile: UploadFile = File(...),
    sourceFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> StreamingResponse:
    """Adapt a garment/armour piece so it follows a base body's silhouette.

    Two uploads, like /bake: `meshFile` is the PIECE being modified (matching
    every other route's meaning of meshFile) and `sourceFile` is the base body
    it is fitted to.

    Both meshes must already be in ONE SHARED WORLD SPACE -- the client bakes
    each piece's placement into the GLB it uploads. A proximity query between
    meshes in different spaces is meaningless, and nothing here re-implements
    the client's TRS or mirroring.

    Returns POSITIONS, not geometry: the terminal `done` event carries
    `positions_b64` (a float32 xyz array in the input's vertex order) instead of
    the usual `mesh_b64`. The fit never changes vertex count or order, so the
    client applies just the coordinates onto its own geometry and keeps its UVs,
    materials and skinning. See services/assembly_fit.run_fit.
    """
    opts = _parse_options(options, FitOptions)
    piece_bytes = await _read_upload(meshFile)
    body_bytes = await _read_upload(sourceFile)

    piece = load_mesh(piece_bytes, meshFile.filename or "piece.glb")
    body = load_mesh(body_bytes, sourceFile.filename or "body.glb")

    def run(emit):
        return run_fit(piece, body, opts, progress=emit)

    return stream_payload(run, "Fit")


@router.post("/hidden-faces")
async def hidden_faces(
    meshFile: UploadFile = File(...),
    sourceFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> StreamingResponse:
    """Find the faces of a base body that the armour completely hides.

    Two uploads, following /fit: `meshFile` is the BODY (the thing being
    modified) and `sourceFile` is every occluding piece, concatenated.

    Both must already be in ONE SHARED WORLD SPACE, as everywhere else in the
    assembly pipeline.

    Returns a per-face MASK, not a mesh: the terminal `done` event carries
    `mask_b64`, one byte per face in the uploaded face order. Deleting faces
    changes the vertex count, and the base is usually rigged -- trimesh cannot
    carry skinning through a load, so the client applies the mask to its own
    geometry and keeps every attribute. See services/hidden_faces.
    """
    opts = _parse_options(options, HiddenFaceOptions)
    body_bytes = await _read_upload(meshFile)
    occluder_bytes = await _read_upload(sourceFile)

    body = load_mesh(body_bytes, meshFile.filename or "body.glb")
    occluders = load_mesh(occluder_bytes, sourceFile.filename or "occluders.glb")

    def run(emit):
        return run_hidden_faces(body, occluders, opts, progress=emit)

    return stream_payload(run, "Hidden faces")


@router.post("/segment")
async def segment(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> StreamingResponse:
    """Smart Segmentation — analyse the mesh into a hierarchy of parts.

    Returns arrays, not geometry: the merge history, its costs, and the map from
    each original face onto the analysis proxy. The client replays that history
    with a union-find to whatever part count its slider asks for, so the Parts
    slider costs no round trip and there is nothing here to stream a mesh back
    from. Builds its own envelope for the same reason `/meshes/bake` does.

    The arrays are base64 raw typed arrays rather than JSON numbers — `mapping`
    alone is one int32 per triangle, and a 200k-face mesh would otherwise ship as
    a megabyte and a half of decimal text for the browser to parse element by
    element.
    """
    opts = _parse_options(options, SegmentOptions)
    data = await _read_upload(meshFile)
    # process=False inside load_mesh is what makes the face order returned here
    # match the caller's index buffer. Do not "clean up" the load.
    mesh = load_mesh(data, meshFile.filename or "mesh.glb")

    def run(emit):
        return run_segment(mesh, opts, progress=emit)

    return stream_payload(run, "Smart Segmentation")


@router.post("/shape-skeleton")
async def shape_skeleton(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> dict:
    """Curve skeleton of the mesh as a graph (nodes, edges with medial polylines
    and tube radii) - what the AI rigging tools read limbs from.

    Single JSON response like /inspect: it returns numbers, not geometry, and
    finishes in a few seconds. The mesh must already be in the caller's world
    space (the Node side sends a flattened triangle soup), so the coordinates
    come back in the same frame.
    """
    opts = _parse_options(options, ShapeSkeletonOptions)
    data = await _read_upload(meshFile)
    mesh = load_mesh(data, meshFile.filename or "mesh.glb")
    try:
        return await run_in_threadpool(run_shape_skeleton, mesh, opts)
    except Exception as exc:  # noqa: BLE001 - surface as a clean HTTP error
        raise HTTPException(status_code=500, detail=f"Shape skeleton failed: {exc}") from exc


@router.post("/inspect")
async def inspect(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> dict:
    """Game-Ready check — analyse the mesh and return a pass/warn/fail report.

    Single-artifact endpoint (no SSE, like /thumbnail): nothing is generated, so
    there is no mesh to stream back and the analysis finishes in seconds. It runs
    in a threadpool because the UV raster and topology walk are CPU-bound and
    would otherwise stall the event loop.
    """
    opts = _parse_options(options, InspectOptions)
    data = await _read_upload(meshFile)
    scene = load_scene(data, meshFile.filename or "mesh.glb")
    mesh = scene_to_mesh(scene)
    try:
        return await run_in_threadpool(run_inspect, scene, mesh, opts)
    except Exception as exc:  # noqa: BLE001 — surface as a clean HTTP error
        raise HTTPException(status_code=500, detail=f"Game-Ready check failed: {exc}") from exc


@router.post("/thumbnail")
async def thumbnail(meshFile: UploadFile = File(...)) -> dict:
    """Render a GLB to a 512x512 PNG thumbnail (headless Blender subprocess).

    Single-artifact endpoint (no SSE): returns plain JSON with the PNG base64 in
    `preview_b64`. Used by the Node backend to give server-side-generated meshes
    (ComfyUI / external-API, driven over MCP) a thumbnail — those never get the
    browser's WebGL render. The render runs in a threadpool so the bpy subprocess
    does not block the event loop.
    """
    data = await _read_upload(meshFile)
    try:
        png = await run_in_threadpool(render_mesh_thumbnail, data)
    except Exception as exc:  # noqa: BLE001 — surface as a clean HTTP error
        raise HTTPException(status_code=500, detail=f"Thumbnail render failed: {exc}") from exc
    return {"preview_b64": base64.b64encode(png).decode("ascii")}

@router.post("/beauty")
async def beauty(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> dict:
    """Path-traced shots of a model (headless Blender, Cycles) for "Model with AI".

    The cameras and the light come resolved from modeling/render.js, so a shot
    frames and lights the model like the fast JS preview. JSON, not SSE: one
    body with every PNG base64 in `images_b64`, the device Cycles used and the
    seconds it took.
    """
    opts = _parse_options(options, BeautyOptions)
    data = await _read_upload(meshFile)
    try:
        result = await run_in_threadpool(render_beauty, data, opts.model_dump())
    except Exception as exc:  # noqa: BLE001 - surface as a clean HTTP error
        raise HTTPException(status_code=500, detail=f"Beauty render failed: {exc}") from exc
    return {
        "images_b64": [base64.b64encode(png).decode("ascii") for png in result["images"]],
        "device": result.get("device"),
        "seconds": result.get("seconds"),
    }


_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}


@router.post("/script")
async def script(body: ScriptRequest, request: Request) -> StreamingResponse:
    """Run an AI-written Blender Python script; stream progress, then its meshes.

    The `script` op of "Model with AI". Executing code is a different order of
    risk from every other route here, so it is refused unless the caller is
    this machine (the service may listen on 0.0.0.0 for remote GPU use) and
    sends the X-GenStudio-Script header (a cross-site page cannot add it
    without a CORS preflight, which fails). The Node backend checks that the
    user allowed scripts before it calls this.
    """
    client = request.client.host if request.client else ""
    host = (request.headers.get("host") or "").rsplit(":", 1)[0].strip("[]").lower()
    if client not in _LOOPBACK_HOSTS or host not in _LOOPBACK_HOSTS:
        raise HTTPException(status_code=403, detail="Blender scripts run only for callers on this machine.")
    if request.headers.get("x-genstudio-script") != "1":
        raise HTTPException(status_code=403, detail="Missing the X-GenStudio-Script header.")

    def run(emit):
        return run_script(body.code, body.params, param_names=body.param_names,
                          inputs=[i.model_dump() for i in body.inputs], max_triangles=body.max_triangles,
                          max_objects=body.max_objects, emit=emit)

    return stream_payload(run, "Blender script")


@router.post("/impostor")
async def impostor(
    meshFile: UploadFile = File(...),
    options: str | None = Form(None),
) -> StreamingResponse:
    """Bake a hemi-octahedral impostor atlas for any mesh.

    The baker is the tree generator's, unchanged and not copied: it always took a
    plain `trimesh.Scene` and never knew anything about trees, it was simply only
    ever reachable through /tree/lods. A building wants exactly the same thing
    for its most distant level, and so would any other large static prop.

    Returns images rather than geometry the way `/meshes/bake` does, plus the
    billboard GLB and the `meta` an impostor shader needs to pick and blend
    views.
    """
    opts = _parse_options(options, ImpostorOptions)
    data = await _read_upload(meshFile)
    scene = load_scene(data, meshFile.filename or "mesh.glb")

    def run(emit):
        result = bake_impostor(
            scene,
            grid=opts.grid,
            tile=opts.tile,
            seed=opts.seed,
            samples_per_pixel=opts.samples_per_pixel,
            on_progress=lambda frac, label: emit("impostor", frac, label),
            name=opts.name,
        )
        return {
            "format": "glb",
            "mesh_b64": base64.b64encode(result["glb"]).decode("ascii"),
            "maps": {
                "albedo": base64.b64encode(result["albedo_png"]).decode("ascii"),
                "normal": base64.b64encode(result["normal_png"]).decode("ascii"),
            },
            "meta": result["meta"],
        }

    return stream_payload(run, "Impostor")
