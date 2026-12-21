"""Auto-Retopo pipeline orchestrator.

    from autoretopo import AutoRetopo, RetopoConfig
    ar = AutoRetopo(RetopoConfig(target_faces=6000))
    result = ar.run("BabyRaptor.glb")
    result.export("baby_retopo.glb")
    print(result.metrics)

Pipeline: ingest -> watertight shell -> field-adaptive remesh -> silhouette
projection -> (optional mirror) -> (optional quad remesh + guard) -> metrics.

With quads on, the triangle result is still built in full: the quad remesh
(AutoRemesher, see quadremesh.py) runs on the same shell and replaces it only
when it passes the guard in `_quad_stage`. Mirror is skipped then - the quad
remesher has no symmetry option, and folding a quad mesh across a plane would
cut its quads into triangles.
"""
from __future__ import annotations
import time
import numpy as np
import trimesh

from .config import RetopoConfig
from . import ingest, shell, remesh, project, metrics, meshutil, gpu, mirror, quadremesh, adaptive


class RetopoResult:
    def __init__(self, original, mesh, metrics_dict, timings, config, quad_faces=None,
                 mirror_info=None, quad_info=None):
        self.original = original
        self.mesh = mesh                  # trimesh.Trimesh (triangles)
        self.metrics = metrics_dict
        self.timings = timings
        self.config = config
        self.quad_faces = quad_faces      # (sides, idx) polygons over mesh.vertices when the
                                          # quad result was kept, else None
        self.mirror_info = mirror_info    # mirror.apply() report, None when mirror is off
        self.quad_info = quad_info        # _quad_stage() report, None when quads is off

    def export(self, path: str):
        self.mesh.export(path)
        return path

    @property
    def vertices(self):
        return np.asarray(self.mesh.vertices)

    @property
    def faces(self):
        return np.asarray(self.mesh.faces)


class AutoRetopo:
    def __init__(self, config: RetopoConfig | None = None):
        self.cfg = config or RetopoConfig()

    def _log(self, *a):
        if self.cfg.verbose:
            print(*a, flush=True)

    def run(self, path_or_mesh, progress=None, part_labels=None) -> RetopoResult:
        """``part_labels``: a Smart Segmentation part per face of the mesh
        passed in, read with cfg.part_weights (smart density only)."""
        cfg = self.cfg
        t = {}
        # Parts are matched by position, not face index: ingest repairs the
        # mesh, and the stages work on a reduced copy or a voxel shell.
        self._parts = None
        if (part_labels is not None and cfg.part_weights and not isinstance(path_or_mesh, str)
                and len(part_labels) == len(path_or_mesh.faces)):
            from scipy.spatial import cKDTree
            centres = np.asarray(path_or_mesh.triangles_center, float)
            self._parts = (cKDTree(centres), np.asarray(part_labels, np.int64))

        def report(stage, frac, message=""):
            if progress is not None:
                try:
                    progress(stage, float(frac), message)
                except Exception:
                    pass

        t0 = time.time()
        # Where each stage starts on the progress bar. The quad stage (up to three
        # AutoRemesher runs) is the long one when it is on, so it gets the room.
        at = ({"shell": 0.05, "remesh": 0.20, "project": 0.36, "mirror": 0.42,
               "quad": 0.45, "quad_end": 0.93, "metrics": 0.95} if cfg.quads else
              {"shell": 0.08, "remesh": 0.38, "project": 0.72, "mirror": 0.86,
               "quad": 0.90, "quad_end": 0.90, "metrics": 0.95})

        report("ingest", 0.02, "Loading mesh")
        if isinstance(path_or_mesh, str):
            original = ingest.load_mesh(path_or_mesh)
        else:
            original = ingest.repair(path_or_mesh)
        t["ingest"] = time.time() - t0
        self._log(f"[ingest] {len(original.faces)} faces, "
                  f"{meshutil.num_components(original.vertices, original.faces)} components, "
                  f"watertight={original.is_watertight}")

        # Stage 1: base layer
        t0 = time.time()
        backend = gpu.resolve_backend(cfg.device)   # cached probe; also used for the UI message
        report("shell",
               at["shell"],
               (f"Building watertight shell ({backend.name})" if cfg.watertight
                else "Preparing surface"))
        # Watertight with smart density's quadric engine goes surface-first:
        # simplify the REAL surface, then close it (remesh.finalize_watertight),
        # and only build the voxel shell if that cannot be closed. A shell has
        # no truly flat area (its smoothed staircase is bumpy everywhere), so
        # quadric decimation of it cannot merge a panel into a few big faces:
        # tractor 352 at 10k came out with near-uniform triangles (largest 22x
        # the median) where simplify-then-close gives the box look (113x).
        # Quads still need the shell (the quad remesher's input).
        surface_first = (cfg.watertight and cfg.smart_density and cfg.smart_engine in ("qem", "hardsurface")
                         and not cfg.quads)
        if cfg.watertight and not surface_first:
            V, F = self._shell(original, backend)
        elif surface_first:
            V, F = np.asarray(original.vertices), np.asarray(original.faces)
            self._log("[shell] deferred (smart density: simplify the surface, then close it)")
        else:
            V, F = np.asarray(original.vertices), np.asarray(original.faces)
            self._log("[shell] skipped (surface mode)")
        t["shell"] = time.time() - t0

        # Stage 2: clean topology
        t0 = time.time()
        report("remesh", at["remesh"], "Building clean topology")
        # Pre-decimate very large inputs so remeshing stays fast and robust. Only in
        # feature mode (its purpose: huge hard-surface scans); on fragmented organic
        # meshes it chews component boundaries and the remesher then can't coarsen.
        if not cfg.watertight and cfg.preserve_features and len(F) > cfg.work_face_cap:
            V, F = remesh.pre_decimate(V, F, cfg.work_face_cap, verbose=cfg.verbose)
            self._log(f"[pre-decimate] {len(F)} faces")

        base_V, base_F = V, F   # what the quad remesher starts from, too
        feat = cfg.preserve_features
        smart_info = None
        watertight_route = "shell" if cfg.watertight else None
        if cfg.smart_density and (cfg.smart_engine in ("qem", "hardsurface") or adaptive.available()):
            smart_info = self._smart_remesh(V, F, original)
        if surface_first and smart_info is not None:
            Vc, Fc = remesh.close_surface(smart_info["V"], smart_info["F"], verbose=cfg.verbose)
            if trimesh.Trimesh(Vc, Fc, process=False).is_watertight:
                smart_info["V"], smart_info["F"] = Vc, Fc
                watertight_route = "surface"
                self._log("[smart] simplified surface closed: no voxel shell needed")
            else:
                closed = None
                if smart_info.get("engine") == "hardsurface":
                    # Meshes of many touching pieces (asset 104: 108) weld into
                    # junctions meshoptimizer turns into hundreds of
                    # non-manifold edges; quadric decimation closes those.
                    self._log("[smart] the Hard surface result does not close; trying Game low poly")
                    alt = self._smart_qem(V, F, original)
                    if alt is not None:
                        Vc, Fc = remesh.close_surface(alt["V"], alt["F"], verbose=cfg.verbose)
                        if trimesh.Trimesh(Vc, Fc, process=False).is_watertight:
                            alt["V"], alt["F"] = Vc, Fc
                            alt["fallback_from"] = "hardsurface"
                            closed = alt
                if closed is not None:
                    smart_info = closed
                    watertight_route = "surface"
                else:
                    # e.g. a soup of loose fragments: the shell is what closes those
                    self._log("[smart] the simplified surface does not close; building the voxel shell")
                    V, F = self._shell(original, backend)
                    base_V, base_F = V, F
                    smart_info = self._smart_remesh(V, F, original)
        elif surface_first:
            V, F = self._shell(original, backend)
            base_V, base_F = V, F
        if smart_info is not None:
            V, F = smart_info.pop("V"), smart_info.pop("F")
            if watertight_route:
                smart_info["watertight_route"] = watertight_route
            self._log(f"[smart] {len(F)} faces, {smart_info['tips']} extremities boosted")
        else:
            V, F = remesh.isotropic_remesh(
                V, F, cfg.target_faces, adaptive=cfg.adaptive, iters=cfg.remesh_iters,
                feature_deg=(cfg.feature_angle if feat else cfg.feature_deg),
                calibrate_passes=cfg.calibrate_passes, verbose=cfg.verbose,
                smoothflag=True, reproject=True, checksurfdist=feat, maxsurfdist_pct=1.0,
                # Measured on the watertight shell only (see isotropic_remesh); surface
                # mode keeps the old recalibrate-either-way behaviour until it is measured.
                stop_on_overshoot=cfg.watertight and cfg.adaptive)
            # hit the budget exactly: decimate the (slightly over) adaptive result
            if len(F) > cfg.target_faces * 1.05:
                V, F = remesh.decimate_to_target(V, F, cfg.target_faces)
                self._log(f"[decimate] -> {len(F)} faces (budget {cfg.target_faces})")
        t["remesh"] = time.time() - t0
        self._log(f"[remesh] {len(F)} faces")

        # Stage 3: silhouette projection
        # Watertight mode MUST project: the remesher's reprojection targets the shell
        # (its own input), so only this stage pulls the mesh onto the true original
        # surface and removes residual voxel bias. The preserve_features skip applies
        # only in surface mode, where the remesher already reprojects onto the
        # original and a closest-point snap on noisy hard surfaces hurts.
        t0 = time.time()
        do_project = cfg.project and (cfg.watertight or not cfg.preserve_features)
        if smart_info is not None and smart_info.get("engine") in ("qem", "hardsurface") and (
                not cfg.watertight or smart_info.get("watertight_route") == "surface"):
            # Quadric decimation already put each vertex where it best fits the
            # original; snapping them onto the surface would only add error.
            # (With watertight they fit the shell, so projection still runs.)
            do_project = False
        # Two independent GPU pieces: CuPy runs the per-iteration loop (normals,
        # relax, field smoothing - ~95% of the stage), Warp the closest-point query.
        proj_gpu = [name for name, ok in (("CuPy", gpu.cuda_available()),
                                          ("Warp", gpu.warp_cuda_available())) if ok]
        proj_backend = (f"GPU ({' + '.join(proj_gpu)})"
                        if (do_project and cfg.device != "cpu" and proj_gpu) else "CPU")
        report("project", at["project"],
               f"Projecting to surface ({proj_backend})" if do_project else "Projecting to surface")
        if do_project:
            self._log(f"[project] backend={proj_backend}")
            V = project.project_to_surface(
                V, F, original, iters=cfg.project_iters,
                # the relaxation evens triangle sizes out: smart density's are
                # deliberate, so only the guarded snap runs
                relax_strength=(0.0 if smart_info is not None else cfg.relax_strength),
                device=cfg.device)

        # Hard surface makes long thin triangles on purpose (a flat panel in a
        # few faces): only truly degenerate ones may go, or the panels get holes
        # (tractor 352: 218 open edges with the default threshold).
        sliver_quality = 1e-6 if (smart_info or {}).get("engine") == "hardsurface" else 0.02

        def seal(V, F):
            if cfg.watertight:
                if smart_info is not None:
                    # a simplified shell can still come out with non-manifold edges
                    return remesh.close_surface(V, F, verbose=cfg.verbose)
                return remesh.finalize_watertight(V, F, verbose=cfg.verbose)
            return remesh.clean_slivers(V, F, min_quality=sliver_quality)

        V, F = seal(V, F)
        t["project"] = time.time() - t0

        # Stage 3b (optional): mirror-symmetric output, on the finished surface
        mirror_info = None
        if cfg.mirror and cfg.mirror != "off" and cfg.quads:
            mirror_info = {"applied": False, "axis": None,
                           "reason": "not available with Quad-dominant (the quad remesher has no symmetry)"}
        elif cfg.mirror and cfg.mirror != "off":
            t0 = time.time()
            report("mirror", at["mirror"], "Mirroring")
            V, F, mirror_info = mirror.apply(V, F, original, axis=cfg.mirror,
                                             max_cost=cfg.mirror_max_cost, seal=seal)
            self._log(f"[mirror] " + (f"across {mirror_info['axis'].upper()}, "
                                      f"cost {mirror_info['cost_pct']}%" if mirror_info["applied"]
                                      else f"skipped: {mirror_info.get('reason')}"))
            t["mirror"] = time.time() - t0

        if smart_info is not None and smart_info.get("engine") in ("qem", "hardsurface"):
            # fix_normals turns whole regions inside out where simplification
            # folded touching sheets together; orient each consistent patch by
            # the original surface instead (remesh.orient_patches).
            F = remesh.orient_patches(V, F, original)
            result_mesh = trimesh.Trimesh(V, F, process=False)
        else:
            result_mesh = trimesh.Trimesh(V, F, process=False)
            result_mesh.fix_normals()

        # Stage 4 (optional): quad remesh, kept only if it passes the guard
        quad_faces, quad_info = None, None
        if cfg.quads:
            t0 = time.time()
            quad_info, quad_out = self._quad_stage(
                base_V, base_F, original, result_mesh, do_project,
                lambda frac, msg: report("quad", at["quad"] + (at["quad_end"] - at["quad"]) * frac, msg))
            if quad_out is not None:
                result_mesh, quad_faces = quad_out
            t["quad"] = time.time() - t0

        # Stage 5: metrics
        t0 = time.time()
        report("metrics", at["metrics"], "Computing metrics")
        m = metrics.compute_all(original, result_mesh)
        if smart_info is not None:
            m["smart_density"] = smart_info
        t["metrics"] = time.time() - t0
        t["total"] = sum(t.values())
        self._log(f"[done] {t['total']:.1f}s | "
                  f"hausdorff={m['fidelity']['hausdorff_pct_diag']:.2f}% diag | "
                  f"well-shaped tris={m['triangle_quality']['pct_well_shaped']:.0f}%")

        return RetopoResult(original, result_mesh, m, t, cfg.to_dict(), quad_faces, mirror_info,
                            quad_info)

    def _smart_remesh(self, V, F, original):
        """Adaptive face sizes (adaptive.py): sizing field from curvature and the
        shape skeleton's extremities, followed by the C++ remesher from a proxy of
        (V, F), projected onto (V, F) itself -- the shell in watertight mode, the
        original surface otherwise. Returns dict(V, F, tips, ...) or None, in
        which case the classic remesh runs."""
        cfg = self.cfg
        if cfg.smart_engine == "qem":
            return self._smart_qem(V, F, original)
        if cfg.smart_engine == "hardsurface":
            return self._smart_meshopt(V, F, original)
        try:
            proxy_faces = max(adaptive.PROXY_FACES, 4 * int(cfg.target_faces))
            if len(F) > 1.2 * proxy_faces:
                Vp, Fp = remesh.pre_decimate(V, F, proxy_faces)
            else:
                Vp, Fp = V, F
            proxy = trimesh.Trimesh(np.asarray(Vp, float), np.asarray(Fp, np.int64), process=False)
            proxy.merge_vertices()
            # The remesher drops faces it cannot hold as a manifold, which
            # opened holes in the watertight shell's proxy: split them instead.
            # After the weld, which would join the split copies again.
            Vp, Fp = remesh.split_nonmanifold(proxy.vertices, proxy.faces)
            proxy = trimesh.Trimesh(Vp, Fp, process=False)
            skeleton = None
            try:
                from ..shape_skeleton import run_shape_skeleton
                from ...schemas import ShapeSkeletonOptions
                skeleton = run_shape_skeleton(original, ShapeSkeletonOptions())
            except Exception as exc:  # noqa: BLE001 -- curvature alone still works
                self._log(f"[smart] no skeleton ({exc}); curvature only")
            shape, info, density = adaptive.sizing_shape(proxy, int(cfg.target_faces), skeleton,
                                                         part_weight=self._part_weight_at(proxy.vertices))
            out = adaptive.remesh_to_budget(proxy.vertices, proxy.faces, V, F, proxy, shape,
                                            int(cfg.target_faces), density=density, log=self._log)
            if out is None or len(out[1]) == 0:
                return None
            # A mesh of many tiny loose pieces cannot get below a few faces per
            # piece: when the budget is out of reach, the classic remesh (which
            # decimates to the exact count) does better.
            if abs(len(out[1]) / float(cfg.target_faces) - 1.0) > 0.15:
                self._log(f"[smart] {len(out[1])} faces is too far from the budget; classic remesh")
                return None
            if self._parts is not None:
                info["parts"] = {"weighted": len([w for w in cfg.part_weights.values() if float(w) != 1.0])}
            return {"V": out[0], "F": out[1], "engine": "remesh", "anisotropic": bool(adaptive.ANISOTROPY), **info}
        except Exception as exc:  # noqa: BLE001 -- the classic remesh is the fallback
            self._log(f"[smart] failed ({exc}); classic remesh")
            return None

    def _shell(self, original, backend):
        """The voxel shell: a closed surface around the original (stage 1)."""
        cfg = self.cfg
        self._log(f"[shell] backend={backend.name} (device={cfg.device})")
        res = cfg.shell_resolution
        fitted, peak_mb = shell.fit_resolution_to_budget(original, res, cfg.max_memory_gb)
        if fitted != res:
            self._log(f"[shell] resolution {res} -> {fitted} to fit "
                      f"{cfg.max_memory_gb:.1f} GB budget (est. peak {peak_mb:.0f} MB)")
        V, F = shell.voxel_shell(original, fitted, cfg.shell_close_iter,
                                 cfg.shell_smooth, cfg.shell_samples_per_pitch,
                                 taubin_steps=cfg.shell_taubin, device=cfg.device)
        V, F = shell.largest_component(V, F)
        self._log(f"[shell] {len(F)} faces (watertight base)")
        return V, F

    def _smart_meshopt(self, V, F, original):
        """Smart density, "Hard surface" style: meshoptimizer simplification
        of the welded surface (remesh.decimate_meshopt). Importance goes through
        region budgets: the saved parts with their detail factors when set,
        else the skeleton's extremity boost binned into regions (weight =
        sqrt of the bin's mean boost -- the full boost gave the girl's head
        38% of the budget)."""
        cfg = self.cfg
        try:
            welded = trimesh.Trimesh(np.asarray(V, float), np.asarray(F, np.int64), process=False)
            welded.merge_vertices()
            V, F = np.asarray(welded.vertices), np.asarray(welded.faces)
            region, weights, tips = None, None, 0
            if self._parts is not None:
                region = self._parts_at(V)
                weights = {int(k): float(v) for k, v in cfg.part_weights.items()}
            else:
                try:
                    from ..shape_skeleton import run_shape_skeleton
                    from ...schemas import ShapeSkeletonOptions
                    boost, tips = adaptive.extremity_boost(run_shape_skeleton(original, ShapeSkeletonOptions()), V)
                    if tips:
                        region = np.digitize(boost, [1.25, 2.0, 3.0, 4.0])
                        weights = {int(b): float(np.sqrt(boost[region == b].mean()))
                                   for b in np.unique(region)}
                except Exception as exc:  # noqa: BLE001 -- unweighted still works
                    self._log(f"[smart] no skeleton ({exc}); unweighted")
            out = remesh.decimate_meshopt(V, F, int(cfg.target_faces), region, weights)
            if out is None or len(out[1]) == 0:
                return None
            info = {"tips": int(tips), "engine": "hardsurface", "anisotropic": True}
            if self._parts is not None:
                info["parts"] = {"weighted": len([w for w in cfg.part_weights.values() if float(w) != 1.0]),
                                 "faces": {str(k): v for k, v in (out[2] or {}).items()}}
            return {"V": out[0], "F": out[1], **info}
        except Exception as exc:  # noqa: BLE001 -- the classic remesh is the fallback
            self._log(f"[smart] failed ({exc}); classic remesh")
            return None

    def _parts_at(self, points):
        """Part label at each point (nearest face centre of the uploaded mesh),
        or None without parts."""
        if self._parts is None:
            return None
        tree, labels = self._parts
        _, i = tree.query(np.asarray(points, float), workers=-1)
        return labels[i]

    def _part_weight_at(self, points):
        """cfg.part_weights at each point (1 where unset), or None."""
        lab = self._parts_at(points)
        if lab is None:
            return None
        w = {int(k): float(v) for k, v in self.cfg.part_weights.items()}
        return np.array([w.get(int(p), 1.0) for p in lab])

    def _smart_qem(self, V, F, original):
        """Smart density, quadric engine: the skeleton's extremity boost as a
        per-vertex weight on quadric decimation (remesh.decimate_weighted)."""
        cfg = self.cfg
        try:
            # Weld first: AI meshes often arrive split along UV / normal seams,
            # and quadric decimation keeps every such seam as a boundary, gets
            # stuck, and its no-topology retry then tears the mesh (asset 295:
            # 12,785 vertices on 9,911 positions -> 66 pieces, 30% lost).
            welded = trimesh.Trimesh(np.asarray(V, float), np.asarray(F, np.int64), process=False)
            welded.merge_vertices()
            V, F = np.asarray(welded.vertices), np.asarray(welded.faces)
            if len(F) > 1.2 * cfg.work_face_cap:
                # the cheap unweighted pass first (1M -> 120k), as the quality
                # pass would take several times longer on the full mesh
                V, F = remesh.pre_decimate(V, F, cfg.work_face_cap)
            skeleton = None
            try:
                from ..shape_skeleton import run_shape_skeleton
                from ...schemas import ShapeSkeletonOptions
                skeleton = run_shape_skeleton(original, ShapeSkeletonOptions())
            except Exception as exc:  # noqa: BLE001 -- unweighted still works
                self._log(f"[smart] no skeleton ({exc}); unweighted")
            weight, tips = (adaptive.extremity_boost(skeleton, np.asarray(V, float)) if skeleton
                            else (np.ones(len(V)), 0))
            face_part = self._parts_at(np.asarray(V)[np.asarray(F)].mean(axis=1)) if self._parts else None
            info = {"tips": int(tips), "engine": "qem", "anisotropic": True}
            if face_part is not None:
                # per-part detail: each part's natural share x its weight
                V2, F2, per_part = remesh.decimate_part_budgets(
                    V, F, int(cfg.target_faces), face_part, cfg.part_weights,
                    vertex_weight=(weight if tips else None))
                info["parts"] = {"weighted": len([w for w in cfg.part_weights.values() if float(w) != 1.0]),
                                 "faces": {str(k): v for k, v in per_part.items()}}
                self._log(f"[smart] part budgets: {per_part}")
            else:
                V2, F2 = remesh.decimate_weighted(V, F, int(cfg.target_faces), weight)
            if len(F2) == 0:
                return None
            return {"V": V2, "F": F2, **info}
        except Exception as exc:  # noqa: BLE001 -- the classic remesh is the fallback
            self._log(f"[smart] failed ({exc}); classic remesh")
            return None

    def _quad_stage(self, V0, F0, original, tri_mesh, do_project, report):
        """AutoRemesher on the same base as the triangle path, cleaned up and
        projected like it, then judged against the triangle result.

        Returns (info, None) to keep the triangles, or
        (info, (triangulated quad mesh, (sides, idx))) to use the quads."""
        cfg = self.cfg
        target_quads = max(25, int(cfg.target_faces) // 2)   # the budget is in triangles
        info = {"requested": True, "applied": False, "engine": "autoremesher",
                "target_quads": target_quads}
        report(0.0, "Quad remeshing")
        try:
            Vq, sides, idx, cal = quadremesh.remesh_to_budget(
                V0, F0, target_quads, passes=cfg.quad_calibrate_passes,
                progress=lambda f, msg: report(0.85 * f, msg), log=self._log,
                adaptivity=cfg.quad_adaptivity, anisotropy=cfg.quad_anisotropy,
                sharp_edge_deg=cfg.quad_sharp_angle)
        except quadremesh.QuadRemeshUnavailable as e:
            info.update(available=False, reason=str(e))
            self._log(f"[quad] unavailable: {e}")
            return info, None
        except quadremesh.QuadRemeshFailed as e:
            info.update(reason=str(e))
            self._log(f"[quad] {e}")
            return info, None
        info.update(cal)

        report(0.86, "Cleaning up quads")
        sides, idx, duplicates = quadremesh.drop_duplicates(Vq, sides, idx)
        Vq, sides, idx, debris = quadremesh.drop_debris(Vq, sides, idx)
        debris += duplicates
        holes = 0
        if cfg.watertight:
            Vq, sides, idx, holes = quadremesh.seal_holes(Vq, sides, idx)
        info.update(debris_dropped=debris, holes_closed=holes)
        if len(sides) == 0:
            info.update(reason="nothing was left after removing debris")
            return info, None

        if do_project:
            # The triangle path's projection with the tangential relax switched
            # off: relaxing would slide vertices along the triangulation's
            # diagonals and skew the quads. The displacement field alone pulls
            # the result off the shell and onto the true surface.
            report(0.90, "Projecting quads to surface")
            Vq = project.project_to_surface(Vq, quadremesh.fan_triangles(sides, idx), original,
                                            iters=cfg.project_iters,
                                            relax_strength=0.0, device=cfg.device)
        if cfg.watertight:
            sides, idx = quadremesh.orient_outward(Vq, sides, idx)

        report(0.95, "Comparing quads with triangles")
        topo = quadremesh.topology(Vq, sides, idx)
        Vt, Ft, n_pairs = quadremesh.triangulate(Vq, sides, idx)
        quad_mesh = trimesh.Trimesh(Vt, Ft, process=False)
        info["split_for_glb"] = int(topo["quads"] - n_pairs)   # quads fanned around a centre
        info.update({k: topo[k] for k in ("polygons", "quads", "pct_quads", "irregular_vertex_pct",
                                          "boundary_edges", "nonmanifold_edges", "components")})

        tri_V, tri_F = np.asarray(tri_mesh.vertices), np.asarray(tri_mesh.faces)
        tri_components = meshutil.num_components(tri_V, tri_F)
        tri_boundary = int((np.unique(tri_mesh.edges_sorted, axis=0, return_counts=True)[1] == 1).sum())
        tri_dist = _mean_distance(original, tri_mesh, cfg.seed)
        quad_dist = _mean_distance(original, quad_mesh, cfg.seed)
        cost = 100.0 * (quad_dist / max(tri_dist, 1e-12) - 1.0)
        info.update(cost_pct=round(cost, 1), max_cost_pct=cfg.quad_max_cost)

        problems = []
        if topo["nonmanifold_edges"]:
            problems.append(f"{topo['nonmanifold_edges']} non-manifold edges")
        if topo["inconsistent_winding_edges"]:
            problems.append(f"{topo['inconsistent_winding_edges']} edges with flipped neighbours")
        if cfg.watertight and topo["boundary_edges"]:
            problems.append(f"{topo['boundary_edges']} open edges it could not seal")
        elif cfg.watertight and tri_mesh.is_watertight and not quad_mesh.is_watertight:
            # closed as quads but not once split into triangles; triangulate()
            # is built so this cannot happen - a safety net, not an expected path
            problems.append("edges that are no longer manifold once split into triangles")
        elif not cfg.watertight and topo["boundary_edges"] > 1.5 * tri_boundary + 16:
            problems.append(f"{topo['boundary_edges']} open edges (triangles: {tri_boundary})")
        if topo["components"] > tri_components:
            problems.append(f"{topo['components']} pieces (triangles: {tri_components})")
        if topo["pct_quads"] < 85.0:
            problems.append(f"only {topo['pct_quads']:.0f}% quads")
        if cost > cfg.quad_max_cost:
            problems.append(f"{cost:.0f}% further from the original than the triangles "
                            f"(limit {cfg.quad_max_cost:g}%)")
        if problems:
            # Say what the user can act on: on the shell, thin parts (walls,
            # branches, leaves) are what tears a field-aligned quad mesh; on the
            # raw surface it is the input itself (AI meshes are soups of pieces).
            hint = (" Thin parts (walls, branches, leaves) are the usual cause." if cfg.watertight else
                    " Without the watertight shell the remesher works on the raw pieces of the"
                    " input; turn Watertight shell on.")
            info["reason"] = "kept triangles - the quad mesh had " + ", ".join(problems) + "." + hint
            self._log(f"[quad] rejected: {', '.join(problems)}")
            return info, None

        info["applied"] = True
        # glTF has no quads. Recorded for quad-aware consumers: triangles 2k and
        # 2k+1 of this mesh form quad k for k < quad_pairs (quadremesh.triangulate).
        quad_mesh.metadata["quad_pairs"] = int(n_pairs)
        self._log(f"[quad] kept: {topo['quads']} quads ({topo['pct_quads']}%), "
                  f"irregular {topo['irregular_vertex_pct']}%, cost {cost:+.1f}%")
        return info, (quad_mesh, (sides, idx))


def _mean_distance(original, mesh, seed, n=30000):
    """Two-way mean surface distance on a fixed sample, so the triangle and quad
    candidates are compared on the same footing (geometric_fidelity draws fresh
    random samples on every call, which is noise at the scale of the guard)."""
    from scipy.spatial import cKDTree
    a, _ = trimesh.sample.sample_surface(original, n, seed=seed)
    b, _ = trimesh.sample.sample_surface(mesh, n, seed=seed + 1)
    dab, _ = cKDTree(b).query(a)
    dba, _ = cKDTree(a).query(b)
    return 0.5 * float(dab.mean() + dba.mean())
