"""Auto Retopology — bridges the FastAPI route to the bundled `autoretopo` package.

AutoRetopo.run() accepts a trimesh.Trimesh directly (it repairs it internally),
so we pass the uploaded mesh straight through and return the retopologized
trimesh.Trimesh plus the metrics/timings for the UI.
"""
from __future__ import annotations

import trimesh

from ..schemas import AutoRetopoOptions
from .autoretopo import AutoRetopo, RetopoConfig
from .autoretopo import gpu


def run_auto_retopo(mesh: trimesh.Trimesh, options: AutoRetopoOptions, progress=None,
                    parts=None) -> tuple[trimesh.Trimesh, dict, None]:
    cfg = RetopoConfig(
        target_faces=options.target_faces,
        quads=options.quads,
        watertight=options.watertight,
        shell_resolution=options.shell_resolution,
        shell_close_iter=options.shell_close_iter,
        shell_smooth=options.shell_smooth,
        shell_taubin=options.shell_taubin,
        shell_samples_per_pitch=options.shell_samples_per_pitch,
        max_memory_gb=options.max_memory_gb,
        adaptive=options.adaptive,
        smart_density=options.smart_density,
        smart_engine=options.smart_engine,
        part_weights={str(k): float(v) for k, v in (options.part_weights or {}).items()},
        remesh_iters=options.remesh_iters,
        feature_deg=options.feature_deg,
        calibrate_passes=options.calibrate_passes,
        preserve_features=options.preserve_features,
        feature_angle=options.feature_angle,
        project=options.project,
        project_iters=options.project_iters,
        relax_strength=options.relax_strength,
        mirror=options.mirror,
        mirror_max_cost=options.mirror_max_cost,
        quad_adaptivity=options.quad_adaptivity,
        quad_anisotropy=options.quad_anisotropy,
        quad_sharp_angle=options.quad_sharp_angle,
        quad_calibrate_passes=options.quad_calibrate_passes,
        quad_max_cost=options.quad_max_cost,
        device=options.device,
        seed=options.seed,
        verbose=False,
    )

    try:
        result = AutoRetopo(cfg).run(mesh, progress=progress, part_labels=parts)
    finally:
        # Long-running server: hand each run's GPU pool back to the driver so the
        # footprint doesn't accumulate across Auto Retopo requests. Also runs on
        # the error path (e.g. a shell-stage OOM) so a failed run cleans up too.
        gpu.free_gpu_memory()

    quad = result.quad_info
    stats = {
        "metrics": result.metrics,
        "timings": result.timings,
        # Quads in the result, or None when quads were off or the guard kept the
        # triangles (the reason is in stats["quad"]).
        "quad_face_count": (quad["quads"] if quad and quad.get("applied") else None),
        "quad": quad,
        "mirror": result.mirror_info,
    }
    # result.mesh is triangles either way: glTF has no quads. When the quads
    # were kept, each quad is two adjacent triangles at the front of the face
    # list and mesh.metadata["quad_pairs"] (glTF mesh extras) says how many.
    # No preview image for retopo (third tuple element kept for a uniform contract).
    return result.mesh, stats, None
