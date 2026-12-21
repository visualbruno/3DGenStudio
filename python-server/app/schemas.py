"""Request option models and response metadata.

Meshes are exchanged as binary file bodies (GLB by default), so these models
describe only the *options* that ride alongside the upload as a JSON form field,
plus the stats we report back in response headers.

The option fields mirror the parameters of the bundled pipelines 1:1:
  - AutoUvOptions      -> autouv.unwrap(...)
  - AutoRetopoOptions  -> autoretopo.RetopoConfig(...)
Defaults match the libraries' own defaults.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class AutoUvOptions(BaseModel):
    """Every parameter accepted by autouv.unwrap()."""

    # --- segmentation ---
    max_cone_deg: float = Field(default=50.0, ge=1.0, le=180.0,
                                description="Normal-cone cap (deg). Higher = fewer, more distorted charts.")
    sharp_weight: float = Field(default=0.35, ge=0.0, le=1.0,
                                description="How strongly sharp edges attract seams.")
    min_faces: int = Field(default=20, ge=1, le=100000,
                           description="Charts smaller than this are dissolved into neighbours.")
    min_area_frac: float = Field(default=0.004, ge=0.0, le=1.0,
                                 description="Min chart area as a fraction of total surface area.")
    fold_cap_deg: float = Field(default=88.0, ge=1.0, le=180.0,
                                description="Dihedral fold cap that forces a seam.")

    # --- refinement (LSCM-validated chart merge) ---
    refine: bool = Field(default=True, description="Run the LSCM-validated merge pass (off = faster, more charts).")
    refine_target_faces: int = Field(default=80, ge=1, le=100000,
                                     description="Charts below this face count are merge candidates.")
    refine_ad_thresh: float = Field(default=1.32, ge=1.0, le=10.0,
                                    description="Max angle-distortion ratio a merge may introduce.")

    # --- parameterization ---
    method: Literal["auto", "lscm", "arap", "planar"] = Field(
        default="auto", description="Per-chart flattening method.")
    arap_iters: int = Field(default=4, ge=0, le=100,
                            description="As-rigid-as-possible iterations (0 = LSCM/planar only).")

    # --- packing ---
    resolution: int = Field(default=1024, ge=64, le=8192,
                            description="Atlas resolution used to size padding (px).")
    padding_texels: int = Field(default=4, ge=0, le=64, description="Inter-island padding in texels.")
    pack_shapes: bool = Field(default=True,
                              description="Pack islands by their real outline, so they nest into each other's "
                                          "notches (~10-15% more texels per island than packing their "
                                          "bounding boxes; a few seconds more). Off = box packing.")
    fill_space: bool = Field(default=False,
                             description="Let the smaller islands grow (up to 2x) into the space the biggest "
                                         "ones leave free, so the texture is better used. Texel density is "
                                         "no longer the same on every island. Slower.")
    diagonal_islands: bool = Field(default=False,
                                   description="Let a long island that spans the atlas (a staff, a spear, a "
                                               "belt) lie diagonally when that lets every island scale up. "
                                               "Needs pack_shapes. Off = every island stays axis-aligned.")

    # --- topology repair ---
    weld: bool = Field(default=True, description="Proximity-weld coincident verts before unwrapping.")
    weld_tol_frac: float = Field(default=0.1, ge=0.0, le=1.0,
                                 description="Weld tolerance as a fraction of median edge length.")

    # --- shading ---
    preserve_normals: bool = Field(default=True,
                                   description="Carry the input mesh's own vertex normals through the unwrap, so "
                                               "shading is unchanged. Turn off to rebuild them from the geometry.")
    normal_smooth_deg: float = Field(default=180.0, ge=0.0, le=180.0,
                                     description="Smoothing angle used only when normals are rebuilt (no input "
                                                 "normals, or preserve off): edges sharper than this stay hard. "
                                                 "180 = fully smooth, 0 = fully faceted.")

    # --- seam placement ---
    hide_seams: bool = Field(default=True,
                             description="Price seams by visibility (ray-cast occlusion + concavity) so borders and "
                                         "cuts move into creases and hidden places.")
    hide_strength: float = Field(default=1.0, ge=0.0, le=4.0,
                                 description="How much more a seam costs on open, visible surface than in a "
                                             "hidden crease. 0 = only length and sharpness matter.")
    refine_borders: bool = Field(default=True,
                                 description="Move every chart border onto the cheapest route near it (min-cut): "
                                             "shorter, straighter seams on creases / hidden edges. Moves that "
                                             "would flatten worse are refused.")
    border_rings: int = Field(default=4, ge=1, le=16,
                              description="How many face rings either side of a border it may move.")
    part_islands: bool = Field(default=False,
                               description="With saved parts: make each part ONE island and open it with "
                                           "seams cut inside the island (like a pelt), instead of cutting "
                                           "the part into many low-distortion charts. A part that cannot be "
                                           "laid out cleanly that way (flipped triangles, folds, heavy "
                                           "stretch) is split, and as a last resort cut into normal charts. "
                                           "Fewer islands, a little more distortion.")
    rejoin: bool = Field(default=True,
                         description="After flattening, re-join neighbouring islands wherever the union "
                                     "still flattens cleanly: far fewer islands and seams for a little "
                                     "more distortion.")
    rejoin_limit: float = Field(default=1.45, ge=1.05, le=3.0,
                                description="Shear a re-joined island may reach (95th-percentile stretch "
                                            "ratio). Higher = fewer islands, more distortion.")
    absorb_ribbons: bool = Field(default=True,
                                 description="Lay thin strip islands (chamfers, cuffs) back onto the island "
                                             "they border, without re-flattening.")
    relax_creases: bool = Field(default=True,
                                description="Open the sharp creases of badly stretched islands (or split smooth "
                                            "ones in two) so they relax.")
    straighten_seams: bool = Field(default=False,
                                   description="Re-route chart borders with a cost on turning. Helps on quad-based "
                                               "meshes; little effect on triangulated AI meshes.")
    character_rescue: bool = Field(default=True,
                                   description="On organic models whose layout came out sheared or fragmented, "
                                               "also try cutting it like a character (limbs at the joints, front "
                                               "from back) and keep the better result.")
    unroll_bands: bool = Field(default=True,
                               description="Lay bands of revolution (treads, pipes, cans) out as exact rectangles.")
    stack_repeats: bool = Field(default=False,
                                description="Give rigid copies and rotational repeats their master's UVs (stacked). "
                                            "Stacked copies cannot be painted differently.")
    symmetry: bool = Field(default=False,
                           description="Find the mirror plane and keep a seam down it (needs a mesh whose "
                                       "triangles are mirrored, e.g. symmetric retopology).")
    orient_up: Literal["off", "x", "y", "z"] = Field(
        default="off", description="Turn every island so this world axis points up the texture (for tiling "
                                   "materials); packing then keeps island orientation.")
    ensure_disks: bool = Field(default=True,
                               description="Cut charts that are not a disk (tubes, closed shells, handles, plates "
                                           "with holes that flatten badly) so they flatten without folding.")


class AutoRetopoOptions(BaseModel):
    """Every field of autoretopo.RetopoConfig."""

    # --- target ---
    target_faces: int = Field(default=6000, ge=50, le=5_000_000,
                              description="Approximate face budget of the output (never above it; may land up to ~10% under).")
    quads: bool = Field(default=False,
                        description="Quad-dominant output via AutoRemesher. The triangle result is built too and is "
                                    "kept instead when the quads fail the guard (open/non-manifold edges, extra pieces, "
                                    "under 85% quads, or more than quad_max_cost % detail lost); stats.quad says which "
                                    "and why. The GLB stores each quad as two adjacent triangles.")

    # --- base generation (watertight shell) ---
    watertight: bool = Field(default=True,
                             description="Build a unified voxel shell (robust) vs. remesh the surface directly.")
    shell_resolution: int = Field(default=256, ge=16, le=1024,
                                  description="Voxel grid cells along the longest bbox axis.")
    shell_close_iter: int = Field(default=1, ge=0, le=20,
                                  description="Morphological closing iterations to bridge cracks.")
    shell_smooth: float = Field(default=0.4, ge=0.0, le=5.0,
                                description="Gaussian sigma (voxels) on the signed-distance field; kills voxel ripple (lower = crisper). Raise toward 1.4 for hard-surface architecture, where voxel staircase on flat walls is what this removes.")
    shell_taubin: int = Field(default=10, ge=0, le=100,
                              description="Taubin polish steps on the dense shell (0 disables).")
    shell_samples_per_pitch: float = Field(default=2.0, ge=1.0, le=8.0,
                                           description="Surface sampling density (>=2 = gap-free coverage).")
    max_memory_gb: float = Field(default=4.0, ge=0.0, le=128.0,
                                 description="Auto-lower shell resolution to fit this budget (0 disables).")

    # --- clean topology (field-adaptive isotropic remeshing) ---
    adaptive: bool = Field(default=True, description="Curvature-adaptive density (more faces where it bends).")
    smart_density: bool = Field(default=True,
                                description="Importance-aware face budget: more faces on hands, head and other "
                                            "extremities found by the shape skeleton, the rest spent as smart_engine "
                                            "decides. Off = the previous uniform remesh + decimation.")
    part_weights: dict[str, float] = Field(
        default_factory=dict,
        description="Detail per Smart Segmentation part, used with smart_density when the request carries the parts "
                    "file: {part label: factor}, 1 = its natural share of the face budget, 2 = about twice, 0.5 = "
                    "half. Unlisted parts stay at 1; the total face budget does not change.")
    smart_engine: Literal["qem", "hardsurface", "remesh"] = Field(
        default="qem",
        description="Smart density style. 'qem' (Game low poly): importance-weighted quadric decimation -- vertices "
                    "placed where they best fit, clean on organic shapes and thin cloth. 'hardsurface' (Hard surface): "
                    "meshoptimizer -- keeps original vertices, flat panels become a few long triangles, box edges stay "
                    "crisp; can leave spikes on thin cloth. 'remesh' (Even triangles): the C++ adaptive remesher -- "
                    "evenly shaped triangles, every vertex on the surface; for sculpting / subdivision / simulation.")
    remesh_iters: int = Field(default=5, ge=1, le=100, description="Isotropic remesh iterations.")
    feature_deg: float = Field(default=30.0, ge=0.0, le=180.0, description="Crease angle preserved as a feature.")
    calibrate_passes: int = Field(default=1, ge=0, le=10, description="Extra full remesh passes allowed when the first lands more than ~10% under target_faces (edge length re-derived; nothing else changes). 0 disables.")

    # --- hard-surface / architectural detail preservation ---
    preserve_features: bool = Field(default=False,
                                    description="Hard-surface mode: keep sharp creases crisp, skip smoothing/projection.")
    feature_angle: float = Field(default=25.0, ge=0.0, le=180.0,
                                 description="Crease angle (deg) treated as a hard edge when preserve_features is on.")

    # --- silhouette projection ---
    project: bool = Field(default=True, description="Project the remesh back onto the original surface.")
    project_iters: int = Field(default=10, ge=0, le=100, description="Projection iterations.")
    project_clamp: float = Field(default=1.5, ge=0.0, le=10.0,
                                 description="Ignored. Projection stopped using it when it moved to a smoothed "
                                             "displacement field; still accepted so saved option sets validate.")
    relax_strength: float = Field(default=0.4, ge=0.0, le=1.0,
                                  description="Tangential relaxation factor per iteration.")

    # --- mirror-symmetric output ---
    mirror: Literal["off", "auto", "x", "y", "z"] = Field(
        default="off",
        description="Keep one half of the result and reflect it onto the other, so both sides share "
                    "the same edge flow. 'auto' picks the most symmetric axis.")
    mirror_max_cost: float = Field(default=10.0, ge=0.0, le=1000.0,
                                   description="Revert the mirror when it costs more than this % of detail "
                                               "(the model is not symmetric enough). Raise to force it.")

    # --- quad remeshing (AutoRemesher; only when quads is on) ---
    quad_adaptivity: float = Field(default=1.0, ge=0.0, le=1.0,
                                   description="Quad size follows curvature: 0 = uniform, 1 = smaller quads where it bends.")
    quad_anisotropy: float = Field(default=1.0, ge=0.0, le=1.0,
                                   description="Quad elongation: 0 = square quads, 1 = stretched along the flatter direction "
                                               "(long on tubes and ridges, square on spheres).")
    quad_sharp_angle: float = Field(default=90.0, ge=30.0, le=180.0,
                                    description="Dihedral angle (deg) treated as a crease the quad edges follow.")
    quad_calibrate_passes: int = Field(default=2, ge=0, le=5,
                                       description="Re-runs allowed to land the quad count near target_faces / 2 "
                                                   "(the remesher undershoots by 25-57%).")
    quad_max_cost: float = Field(default=25.0, ge=0.0, le=1000.0,
                                 description="Keep the triangles when the quads raise the mean distance to the original "
                                             "by more than this percent.")

    # --- compute backend (shell stage only) ---
    device: Literal["auto", "cpu", "cuda"] = Field(
        default="auto",
        description="Compute backend for the watertight shell stage: 'auto' uses an NVIDIA "
                    "GPU (via CuPy) when available and falls back to CPU; 'cpu' forces CPU; "
                    "'cuda' forces GPU. Other stages always run on CPU.")

    # --- misc ---
    seed: int = Field(default=0, ge=0, description="RNG seed for reproducibility.")


class RepairOptions(BaseModel):
    """Options for the non-manifold / topology repair endpoint.

    Targeted cleanup that resolves non-manifold edges without a full retopo:
    weld coincident verts, drop duplicate/degenerate faces, then either remove
    the offending faces or split the sheets apart, optionally sealing the small
    holes that face removal opens.
    """

    method: Literal["remove", "split"] = Field(
        default="remove",
        description="How to resolve non-manifold edges. 'remove' deletes the "
                    "offending faces (small holes can then be closed); 'split' "
                    "detaches the sheets, keeping all faces but leaving boundary edges.")
    preserve_uv: bool = Field(
        default=True,
        description="Repair surgically so UVs (and therefore the texture) survive: "
                    "only the faces forming the defect are touched, and vertices "
                    "keep their indices. Turn off to fall back to the pymeshlab "
                    "rebuild, which is more aggressive on badly broken meshes but "
                    "welds across UV seams and discards all UVs.")
    close_holes: bool = Field(default=True,
                              description="Close the small holes that face removal opens (also runs a trimesh fill pass).")
    max_hole_size: int = Field(default=30, ge=0, le=5000,
                               description="Largest hole (in boundary edges) to close; bigger openings are left intact.")
    weld: bool = Field(default=True,
                       description="Weld coincident vertices by position before repairing (matches the editor's check). "
                                   "Ignored when preserve_uv is on — that path welds only as an analysis view and "
                                   "never writes the merge back, since welding is what destroys UV seams.")
    remove_small_pieces: bool = Field(default=False,
                                      description="First delete every floating piece (edge-connected, vertices at the "
                                                  "same position counted as one) with fewer than min_piece_faces faces: "
                                                  "the crumbs AI generators scatter around a model. Whole pieces only, "
                                                  "so UVs survive; the biggest piece is always kept.")
    min_piece_faces: int = Field(default=20, ge=1, le=1_000_000,
                                 description="Pieces with fewer faces than this are removed when remove_small_pieces is on.")


class ConvertOptions(BaseModel):
    """Options for the GLB -> FBX engine-export endpoint (headless Blender).

    Presets tune the FBX for the target engine's import pipeline; see
    app/tools/fbx_worker.py for the exact exporter settings each one maps to.
    """

    preset: Literal["unity", "unreal", "generic"] = Field(
        default="generic",
        description="Target engine. 'unity'/'generic' write a meters file with "
                    "scale-1 transforms; 'unreal' bakes the scene to centimeters.")
    unreal_scale_mode: Literal["bake", "units"] = Field(
        default="bake",
        description="Unreal only. 'bake' rescales mesh/armature/animation data "
                    "x100 to native centimeters; 'units' keeps meters and relies "
                    "on UE's 'Convert Scene Unit' import option.")
    bake_fps: int = Field(default=30, ge=1, le=120,
                          description="Frame rate animation takes are baked at.")
    anim_simplify: float = Field(default=1.0, ge=0.0, le=10.0,
                                 description="Baked curve simplification (0 = lossless, larger = smaller files).")


class BakeOptions(BaseModel):
    """Options for the high-to-low texture bake (`/meshes/bake`).

    This is what makes Auto Retopo and Optimize non-destructive: on their own they
    return clean topology with the detail deleted, and baking captures that detail
    as a normal map so the low-poly mesh still reads as the high-poly one.
    """

    maps: list[Literal["normal", "ao", "base_color", "roughness", "metallic"]] = Field(
        default=["normal", "ao"],
        description="Which passes to bake. 'normal' carries the lost silhouette detail, "
                    "'ao' the contact shadow, 'base_color' transfers the source texture, "
                    "and 'roughness'/'metallic' resample the source's PBR channels onto the "
                    "new UVs. When two or more of ao/roughness/metallic are baked they are "
                    "also returned packed into one R/G/B 'orm' texture, which is the form "
                    "glTF expects.")
    resolution: int = Field(default=2048, ge=64, le=8192,
                            description="Output map resolution (px). Cost scales with the square of this.")
    samples: int = Field(default=8, ge=1, le=512,
                         description="Cycles samples. Only the AO pass is noisy enough to need more than a few.")
    cage_extrusion: float = Field(default=0.0, ge=0.0, le=10.0,
                                  description="How far to push the ray origins out along the low-poly normals, "
                                              "in metres. Too small misses detail that sticks out; too large "
                                              "catches surfaces from the other side of the mesh. 0 scales it to "
                                              "the mesh (2% of its bounding-box diagonal), which is right far "
                                              "more often than any fixed distance.")
    max_ray_distance: float = Field(default=0.0, ge=0.0, le=10.0,
                                    description="Ray length limit in metres (0 = unlimited).")
    margin: int = Field(default=8, ge=0, le=64,
                        description="Texels of island dilation, so filtering cannot sample the empty gutter "
                                    "and bleed seams into the surface.")
    align_source: bool = Field(default=True,
                               description="Put the source into the target's space before baking. A bake is "
                                           "ray casting, so a source that sits elsewhere returns blank texels "
                                           "wherever the two stop overlapping — and moving a pivot between "
                                           "picking the source and baking is enough to cause it. Re-centres a "
                                           "source that is the same size, and rescales one whose box is the "
                                           "target's times the SAME factor (a mesh simplified outside the "
                                           "editor against a texturing pass that normalised its output), "
                                           "even with one axis trimmed short by the simplification. Each "
                                           "placement is scored by how much of the target's surface it "
                                           "reaches, and the source only moves when that improves. A source "
                                           "whose axes disagree about the factor any other way is a different "
                                           "object and is never moved; that case is reported in "
                                           "stats.alignment instead.")
    require_overlap: float = Field(default=0.5, ge=0.0, le=1.0,
                                   description="Refuse the bake when, after alignment, less than this "
                                               "fraction of the target's surface has the source within reach "
                                               "(twice the cage extrusion). Fails in seconds instead of "
                                               "spending minutes of ray casting to return blank maps. 0 "
                                               "disables the check.")


class FlattenOptions(BaseModel):
    """Options for the lit-albedo flatten (`/meshes/flatten`).

    Bakes a PBR mesh's whole look — normal detail, occlusion, roughness, metal —
    under a neutral studio light into ONE colour texture, for shaders that cannot
    afford PBR (mobile unlit / Lambert). The mesh must carry a packed,
    non-overlapping atlas as an extra UV set; the client builds it.
    """

    resolution: int = Field(default=2048, ge=64, le=8192,
                            description="Albedo resolution (px). Cost scales with the square of this.")
    samples: int = Field(default=64, ge=1, le=1024,
                         description="Cycles samples per texel. Unlike a data bake this one is lit, so "
                                     "it needs real sampling: 64 is clean on open surfaces, cavities "
                                     "want 128+.")
    lighting: Literal["studio", "soft"] = Field(
        default="studio",
        description="'studio' bakes a soft dome plus a gentle top key light — for UNLIT shaders, where "
                    "the bake is the only light the mesh will ever get. 'soft' bakes occlusion and a "
                    "mild top-down fill only — for SIMPLE LIT shaders, whose own light supplies the "
                    "direction a baked key would double.")
    exposure: float = Field(default=0.0, ge=-3.0, le=3.0,
                            description="Exposure in stops, applied before the highlight roll-off.")
    atlas_uv: int = Field(default=1, ge=1, le=7,
                          description="Which glTF UV set (TEXCOORD_n) holds the packed atlas.")
    margin: int = Field(default=8, ge=0, le=64,
                        description="Texels of island dilation before the gutter fill.")


class InspectOptions(BaseModel):
    """Options for the Game-Ready check (`/meshes/inspect`).

    The check is read-only: it never modifies or returns a mesh, only a report.
    The budgets below are what turns a raw measurement into a pass/warn/fail, so
    they are exposed to the UI rather than hard-coded — a hero prop and a
    background rock have very different definitions of "too many triangles".
    """

    tri_budget: int = Field(default=50_000, ge=1, le=100_000_000,
                            description="Triangle budget. Over it warns; 2x over fails.")
    texture_resolution: int = Field(default=2048, ge=16, le=16384,
                                    description="Atlas resolution texel density is measured against (px).")
    max_material_count: int = Field(default=4, ge=1, le=1000,
                                    description="Material count above which the asset costs extra draw calls.")
    uv_overlap_grid: int = Field(default=512, ge=64, le=4096,
                                 description="Raster grid used to estimate UV island overlap (px).")
    uv_scan_max_faces: int = Field(default=60_000, ge=1000, le=2_000_000,
                                   description="Face cap for the UV overlap raster; bigger meshes are sampled.")
    max_extent: float = Field(default=50.0, gt=0.0,
                              description="Largest bbox dimension expected, in metres (bigger suggests a cm/mm unit mix-up).")
    min_extent: float = Field(default=0.01, gt=0.0,
                              description="Smallest bbox dimension expected, in metres.")
    expect_ground_pivot: bool = Field(default=False,
                                      description="Check that the mesh sits on Y=0 with its pivot at the origin (props/characters).")


class SegmentOptions(BaseModel):
    """Options for Smart Segmentation (`/meshes/segment`).

    The defaults are the ones to leave alone; they segment a typical character or
    prop sensibly. Reach for `convex_eta` when boundaries cut across a bulge they
    should have gone around, and for the two weights when parts are separated by
    the wrong criterion — thickness (a limb vs. a torso) or creases (a panel line).

    Nothing here sets the part count: the endpoint returns the whole merge
    hierarchy and the client picks a level from it.
    """

    proxy_faces: int = Field(default=3000, ge=200, le=50000,
                             description="Face budget of the analysis proxy. Higher = finer boundaries, "
                                         "much slower clustering.")
    sdf_rays: int = Field(default=20, ge=4, le=128,
                          description="Rays per proxy face used to measure thickness.")
    sdf_cone: float = Field(default=120.0, ge=10.0, le=180.0,
                            description="Spread of the ray cone about the inward normal (deg).")
    sdf_alpha: float = Field(default=4.0, ge=1.0, le=64.0,
                             description="Log-normalisation strength. Higher spreads out the thin end.")
    sdf_smooth: int = Field(default=2, ge=0, le=20,
                            description="Bilateral smoothing passes over the thickness field (0 disables).")
    sdf_sigma: float = Field(default=0.08, gt=0.0, le=1.0,
                             description="How different a neighbour may be and still be smoothed with.")
    convex_eta: float = Field(default=0.12, ge=0.0, le=1.0,
                              description="Cost of cutting across a convex ridge relative to a concave crease. "
                                          "Low keeps boundaries in the valleys; 1.0 ignores the distinction.")
    w_thickness: float = Field(default=1.0, ge=0.0, le=10.0,
                               description="Weight on the thickness difference between two regions.")
    w_concavity: float = Field(default=1.0, ge=0.0, le=10.0,
                               description="Weight on the crease angle along their shared boundary.")
    shell_bridge: float = Field(default=2.0, ge=0.0, le=4.0,
                                description="How expensive it is to join two loose shells, as a crease angle cost "
                                            "(2 = a fully folded concave crease). Small shells (eyes, bolts) still "
                                            "join their neighbour early; large ones stay separate parts. 0 joins "
                                            "shells only at the very top of the hierarchy (the old behaviour).")
    min_part: float = Field(default=0.01, ge=0.0, le=0.1,
                            description="Regions smaller than this share of the surface are specks: they join "
                                        "a neighbour before any two real parts merge, so every Parts level is a "
                                        "real part. 0 lets small creased bumps survive as parts.")
    precise: bool = Field(default=True,
                          description="Cast the thickness rays against the full-resolution mesh rather than the "
                                      "proxy. Slower without embreex installed, and the only way thin details "
                                      "measure as thin.")


class CollisionOptions(BaseModel):
    """Options for collision-hull generation (`/meshes/collision`).

    'convex_hull' is the default because it is instantaneous and never fails, and
    for the many props that are broadly convex it is the right answer.
    'decomposition' runs CoACD to approximate a concave shape with several convex
    parts — the shape an engine actually wants, since a single hull swallows every
    cavity — but it costs tens of seconds regardless of triangle count: the work
    is in its Monte-Carlo search over cut planes, not in the geometry. The search
    parameters below are therefore tuned well below CoACD's own defaults, trading
    fidelity a collider does not need for a wait a user will accept.
    """

    method: Literal["decomposition", "convex_hull", "box", "sphere"] = Field(
        default="convex_hull",
        description="Hull strategy. 'decomposition' = CoACD convex decomposition; the rest are single primitives.")
    max_hulls: int = Field(default=16, ge=1, le=256,
                           description="Upper bound on parts produced by the decomposition.")
    threshold: float = Field(default=0.25, ge=0.01, le=1.0,
                             description="CoACD concavity threshold. Lower = more parts, tighter fit, much slower.")
    input_faces: int = Field(default=1000, ge=0, le=1_000_000,
                             description="Decimate the mesh to this many faces before decomposing. "
                                         "A collider needs volume, not surface detail (0 disables).")
    max_hull_vertices: int = Field(default=64, ge=4, le=255,
                                   description="Per-hull vertex budget — the limit physics engines "
                                               "actually impose (PhysX caps at 255). 0 disables.")
    resolution: int = Field(default=1000, ge=100, le=10000,
                            description="CoACD sampling resolution (its own default is 2000).")
    mcts_nodes: int = Field(default=6, ge=2, le=40,
                            description="CoACD search width (its own default is 20).")
    mcts_iterations: int = Field(default=40, ge=10, le=500,
                                 description="CoACD search iterations (its own default is 150).")
    mcts_max_depth: int = Field(default=2, ge=1, le=7,
                                description="CoACD search depth (its own default is 3).")
    preprocess_resolution: int = Field(default=50, ge=20, le=200,
                                       description="CoACD manifold preprocessing resolution.")
    seed: int = Field(default=0, ge=0, description="RNG seed for reproducible decompositions.")


class MeshStats(BaseModel):
    """Reported back to the caller (also surfaced via response headers)."""

    vertex_count: int
    face_count: int
    has_uv: bool

class HiddenFaceOptions(BaseModel):
    """Options for /meshes/hidden-faces."""

    rays: int = Field(
        default=16, ge=4, le=128,
        description="Visibility samples per face, over its outward hemisphere. A face is "
                    "hidden only when EVERY ray is blocked by the occluders, so more rays "
                    "means a stricter test and fewer deletions.",
    )
    max_distance_ratio: float = Field(
        default=0.08, ge=0.0, le=1.0,
        description="How far outside the occluders' bounding box a body face may sit and "
                    "still be considered, as a fraction of the body's diagonal. Only a "
                    "cheap pre-filter -- the ray test decides.",
    )
    erode_rings: int = Field(
        default=1, ge=0, le=8,
        description="Rings of hidden faces next to visible ones to KEEP, as a safety "
                    "margin. 0 deletes right up to the edge of the covered area, which is "
                    "where a hole shows first once the character is posed.",
    )
    device: Literal["auto", "cpu"] = Field(
        default="auto",
        description="'auto' uses the GPU BVH when a CUDA runtime is present.",
    )


class FitLandmarkPair(BaseModel):
    """One "this goes here" pair, in the shared world space both meshes arrive in.

    The client transforms the piece-side point through the same placement matrix
    it bakes into the piece GLB, so the payload cannot disagree with the
    geometry about which space it is in.
    """
    piece: list[float] = Field(..., min_length=3, max_length=3,
                               description="The point on the PIECE, world space.")
    body: list[float] = Field(..., min_length=3, max_length=3,
                              description="Where it should end up on the BASE, world space.")


class FitOptions(BaseModel):
    """Assembly fit: adapt a garment/armour piece to a base body.

    Mirrors app/services/assemblyfit/config.py -- keep the two in step, along
    with DEFAULT_FIT_OPTIONS in src/utils/assemblyFit.js and the MCP zod block.
    """

    stages: list[Literal["rigid", "warp", "shrinkwrap", "penetration"]] = Field(
        default=["shrinkwrap", "penetration"],
        description="Stages to run, in order. 'rigid' seats the piece with a similarity "
                    "transform and never deforms it; 'warp' bends it so each landmark pair "
                    "meets, which is the only stage that can correct PROPORTIONS; 'shrinkwrap' "
                    "conforms the whole piece to the body's shape; 'penetration' only pushes out "
                    "what is inside it. Rigid pieces (plate armour) should use rigid + "
                    "penetration -- conforming the whole shell rounds its edges and bows its "
                    "flats.",
    )
    rigid_allow_scale: bool = Field(
        default=True,
        description="Let the rigid seating resize the piece. Uniform only -- a per-axis scale "
                    "is what turns a cuirass into a squashed cuirass.",
    )
    rigid_scale_limit: float = Field(
        default=1.5, ge=1.0, le=100.0,
        description="How far rigid seating may change the size, as a factor. Tight on purpose: "
                    "the stage resolves CLIPPING rather than rescuing a mis-sized piece. A piece "
                    "that clips everywhere is grown; one that merely floats clear of the body is "
                    "left where it was. Use Fit to region for gross scaling -- it matches extents.",
    )
    rigid_anchor_pull: float = Field(
        default=1.0, ge=0.0, le=100.0,
        description="How much the vertices that are already clear of the body weigh in the "
                    "seating solve, as a multiple of the clipping ones' total. They stop the "
                    "solve inventing a scale change; at equal per-vertex weight they would "
                    "outvote the correction entirely.",
    )
    rigid_move_penalty: float = Field(
        default=0.15, ge=0.0, le=10.0,
        description="What a unit of average movement costs against a unit of average penetration "
                    "depth when deciding whether a seating was worth keeping. Must stay well "
                    "below the share of the piece that is clipping -- at 1.0 the exchange is a "
                    "wash by construction and the stage never moves anything.",
    )
    rigid_iterations: int = Field(
        default=12, ge=1, le=200,
        description="ICP iteration budget for the rigid seating.",
    )
    rigid_trim: float = Field(
        default=0.1, ge=0.0, le=0.9,
        description="Share of the worst correspondences dropped before each rigid solve. Low: "
                    "trimming keeps the pairs that already match, which are the ones arguing "
                    "the piece should not move, and costs measurable accuracy.",
    )
    rigid_try_identity: bool = Field(
        default=True,
        description="Keep the user's placement when the seating does not improve on it.",
    )
    rigid_per_shell: bool = Field(
        default=False,
        description="Seat each connected shell separately. Off by default: AI armour arrives "
                    "as dozens of shells and letting each find its own home scatters the piece.",
    )
    landmarks: list[FitLandmarkPair] = Field(
        default_factory=list,
        description="Landmark pairs driving the 'warp' stage. At least 4, and not all on one "
                    "plane -- fewer than that cannot determine a 3D deformation and the stage "
                    "reports an error rather than doing nothing.",
    )
    warp_smoothing: float = Field(
        default=0.0, ge=0.0, le=100.0,
        description="0 passes the spline exactly through every landmark. Raise it when pairs "
                    "disagree slightly and the exact solution ripples between them.",
    )
    warp_max_amplification: float = Field(
        default=2.0, ge=0.0, le=100.0,
        description="Cap on how much further a vertex may travel than the furthest any landmark "
                    "pair asked for. The guard that catches an ill-conditioned landmark set, "
                    "whose symptom is exactly a huge response to a small request.",
    )
    warp_max_move_ratio: float = Field(
        default=0.15, ge=0.0, le=2.0,
        description="Second cap on warp displacement, as a fraction of the PIECE's own diagonal "
                    "(not the base's -- a cap sized to the body is larger than a boot).",
    )
    warp_clamp_abort_frac: float = Field(
        default=0.25, ge=0.0, le=1.0,
        description="Refuse the warp when more than this share of the piece had to be held back "
                    "by the caps. At that point the deformation is the safety net's, not the "
                    "user's, and returning it silently hands back a mangled piece.",
    )
    rigid_shell_min_faces: int = Field(
        default=50, ge=1, le=100000,
        description="A shell smaller than this is absorbed into its nearest neighbour rather "
                    "than seated on its own. Rivets have no opinion about anatomy.",
    )
    offset: float = Field(
        default=0.004, ge=0.0, le=1.0,
        description="Clearance to leave between the piece and the body, in world units. "
                    "Not zero: a garment sitting exactly on the surface z-fights with it.",
    )
    iterations: int = Field(
        default=20, ge=1, le=200,
        description="Iteration BUDGET per stage. The loop exits early once it stops moving "
                    "anything meaningfully, so a generous value is nearly free.",
    )
    tolerance: float = Field(
        default=0.02, ge=0.0, le=1.0,
        description="Convergence threshold, as a fraction of the piece's mean edge length.",
    )
    vote_rounds: int = Field(
        default=2, ge=0, le=10,
        description="Rounds of sign voting on the inside/outside test. Load-bearing when the "
                    "body is not watertight, which is the norm for AI-generated meshes.",
    )
    smooth_rounds: int = Field(
        default=2, ge=0, le=20,
        description="Laplacian rounds applied to the displacement FIELD each iteration. "
                    "Removes crease-to-crease zigzag; too much stalls narrow penetrations.",
    )
    smooth_alpha: float = Field(
        default=0.45, ge=0.0, le=1.0,
        description="How hard the displacement field is pulled toward its neighbourhood mean.",
    )
    step_clamp: float = Field(
        default=0.5, ge=0.0, le=10.0,
        description="How far a vertex may outrun its neighbours per iteration, in local edge "
                    "lengths. The spike guard. It does not cap uniform motion.",
    )
    field_centres: int = Field(
        default=400, ge=0, le=5000,
        description="Sample points for the smooth conform field. THIS is what preserves a "
                    "garment's thickness: a spline fitted over sparse centres moves a shell's "
                    "inner and outer surfaces together, where a per-vertex projection collapses "
                    "them onto each other. Fewer centres = broader, gentler conform. 0 disables "
                    "smoothing, which flattens the piece onto the body.",
    )
    field_smoothing: float = Field(
        default=1.0, ge=0.0, le=100.0,
        description="Regularisation on that spline. Higher follows the body more loosely.",
    )
    strength: float = Field(
        default=1.0, ge=0.0, le=1.0,
        description="How far the reshape goes, 0..1. A partial conform often looks better: "
                    "the piece takes the body's shape without being pulled tight into its "
                    "concavities, where triangles start to invert.",
    )
    flip_abort_frac: float = Field(
        default=0.01, ge=0.0, le=1.0,
        description="Stop and keep the last good state once this fraction of faces has "
                    "turned inside out. Nothing recovers an inverted triangle, so stopping "
                    "beats reporting the damage. 0 disables the guard.",
    )
    min_thickness: float = Field(
        default=0.0, ge=0.0, le=1.0,
        description="Stop the reshape before the piece's own inner and outer surfaces get "
                    "closer than this. Where they touch, the lining flickers through the "
                    "outside — it looks like a texture bug but it is geometry. World units; "
                    "0 disables the guard.",
    )
    rebuild_shell: bool = Field(
        default=False,
        description="Rebuild the piece's outer surface from its conformed inner surface at "
                    "the thickness measured beforehand. This is what keeps a garment's wall: "
                    "no smooth deformation can contract a surface and preserve thickness. Off by "
                    "default: on a mesh that already self-intersects it makes the lining show "
                    "through more, not less.",
    )
    lock_vertical: bool = Field(
        default=True,
        description="Keep a conformed piece at the height it was placed. The body's normal "
                    "points upward across the shoulders and collarbones, so without this a "
                    "breastplate slides up the torso and onto the neck.",
    )
    preserve_centroid: bool = Field(
        default=True,
        description="Remove any net translation from the conform, so the piece cannot drift "
                    "bodily off the placement the user chose. Local shape change is untouched.",
    )
    max_distance_ratio: float = Field(
        default=0.25, ge=0.0, le=10.0,
        description="Leave vertices further than this x the body's bounding-box diagonal "
                    "untouched, so a cape hem or helmet plume is not sucked onto the torso. "
                    "0 disables the limit.",
    )
    body_face_budget: int = Field(
        default=60000, ge=0, le=2000000,
        description="Decimate the body to at most this many faces before using it as the "
                    "proximity target. Large speedup, negligible accuracy cost. 0 disables.",
    )
    device: Literal["auto", "cpu"] = Field(
        default="auto",
        description="'auto' uses the NVIDIA Warp GPU closest-point query when available "
                    "(roughly 1000x faster than the CPU path) and falls back to trimesh.",
    )

class ImpostorOptions(BaseModel):
    """Options for `/meshes/impostor`.

    HEMI-OCTAHEDRAL, not full: a building and a tree are both rooted to the
    ground and neither is ever seen from below, so spending half the atlas on
    views nobody looks at would halve the resolution of the ones they do.

    `grid` x `grid` views are rendered into one atlas, so the cost is quadratic
    in grid and the atlas is `grid * tile` pixels square. 8 x 128 gives a 1024px
    atlas of 64 views, which is the size the tree generator settled on.
    """

    grid: int = Field(default=8, ge=2, le=16,
                      description="Views per axis of the hemi-octahedral map.")
    tile: int = Field(default=128, ge=32, le=512,
                      description="Pixels per view. grid * tile is the atlas size.")
    seed: int = Field(default=0, ge=0,
                      description="Seeds the sampling jitter, so a bake is repeatable.")
    samples_per_pixel: float = Field(default=5.0, ge=0.5, le=32.0,
                                     description="Supersampling rate of the splat renderer.")
    name: str = Field(default="Impostor", max_length=64,
                      description="Names the billboard node and its material in the GLB.")


class ShapeSkeletonOptions(BaseModel):
    """Options for the shape skeleton (`/meshes/shape-skeleton`) - the curve
    skeleton the AI rigging tools read limbs from.

    `resolution` is voxels along the longest side: 160 resolves fingers on a
    character and legs on a spider; raise it for thin parts (antennae, claws)
    at the cost of time (roughly cubic). The spur settings decide what counts
    as a part sticking out of the body rather than surface noise: a terminal
    branch must protrude past its junction by `spur_ratio` x the body radius
    there plus `spur_min` voxels.
    """

    resolution: int = Field(default=160, ge=48, le=384)
    close_iter: int = Field(default=1, ge=0, le=6)
    smooth: float = Field(default=1.0, ge=0.0, le=3.0)
    open_iter: int = Field(default=0, ge=0, le=4)
    spur_ratio: float = Field(default=0.3, ge=0.0, le=2.0)
    spur_min: float = Field(default=2.0, ge=0.0, le=20.0)
    min_component: float = Field(default=0.02, ge=0.0, le=0.5)
    device: str = Field(default="auto")


class BeautyCamera(BaseModel):
    """One shot, in glTF space (Y up, metres) - as modeling/render.js resolved it."""

    position: list[float] = Field(min_length=3, max_length=3)
    target: list[float] = Field(min_length=3, max_length=3)
    fov: float = Field(default=35.0, ge=5.0, le=120.0, description="Vertical field of view, degrees.")


class BeautyLook(BaseModel):
    """The light of a beauty render: modeling/render.js beautySetup().look (linear colours)."""

    sunDir: list[float] = Field(min_length=3, max_length=3, description="Toward the sun, glTF space.")
    sunColor: list[float] = Field(min_length=3, max_length=3, description="Linear rgb x strength.")
    softness: float = Field(default=0.3, ge=0.0, le=1.0)
    skyStrength: float = Field(default=0.75, ge=0.0, le=20.0)
    envTop: list[float] = Field(min_length=3, max_length=3)
    envHorizon: list[float] = Field(min_length=3, max_length=3)
    bgTop: list[float] = Field(min_length=3, max_length=3)
    bgHorizon: list[float] = Field(min_length=3, max_length=3)
    groundAlbedo: list[float] = Field(min_length=3, max_length=3)
    ground: bool = True
    exposure: float = Field(default=0.0, ge=-10.0, le=10.0)
    sceneRadius: float = Field(default=1.0, gt=0.0)


class BeautyOptions(BaseModel):
    """Options for `/meshes/beauty`: path-traced shots of a model (Blender Cycles)."""

    cameras: list[BeautyCamera] = Field(min_length=1, max_length=4)
    look: BeautyLook
    size: int = Field(default=512, ge=128, le=1536, description="Pixels per shot (square).")
    samples: int = Field(default=64, ge=4, le=2048, description="Path-tracing samples (denoised).")
    clay: bool = Field(default=False, description="One matte grey for every model part.")
    device: Literal["auto", "cpu", "gpu"] = Field(default="auto", description="auto = a GPU when Cycles finds one.")


class ScriptInputMaterial(BaseModel):
    name: str | None = Field(default=None, max_length=63)
    color: list[float | None] | None = Field(default=None, min_length=3, max_length=3, description="sRGB 0..1")
    roughness: float | None = None
    metallic: float | None = None


class ScriptInput(BaseModel):
    """A shape of the model put into the script's scene first (glTF axes, base64)."""

    name: str = Field(min_length=1, max_length=63, pattern=r"^[A-Za-z0-9_-]+$")
    positions_b64: str = Field(description="float32 x, y, z per vertex")
    indices_b64: str = Field(description="uint32, three per triangle")
    material: ScriptInputMaterial | None = None


class ScriptRequest(BaseModel):
    """`/meshes/script`: an AI-written Blender Python script (the modeling `script` op)."""

    code: str = Field(min_length=1, max_length=200_000)
    params: dict[str, float] = Field(default_factory=dict, description="The model's params, as P in the script.")
    param_names: list[str] = Field(default_factory=list, max_length=200, description="Every param of the model (for errors).")
    max_triangles: int = Field(default=300_000, ge=1, le=5_000_000)
    inputs: list[ScriptInput] = Field(default_factory=list, max_length=32)
    max_objects: int = Field(default=64, ge=1, le=256)
