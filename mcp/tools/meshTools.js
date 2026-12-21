import { z } from 'zod';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { toolHandler, createProgressReporter, withAssetUrls, findProjectAsset } from '../client.js';
import { runShapeRigTask } from '../../animation/shapeRig.js';

// Local mesh services behind the Node proxy. auto_uv/auto_retopo/repair/
// convert_fbx/collision/bake run on the Python mesh-tools service (:8200),
// auto_rig on the rigging service (:8300), and optimize/lods/pivot in the Node
// backend itself (gltfpack binary / in-process glTF edit).
const OPERATIONS = {
  auto_uv: { path: '/meshes/auto-uv', sse: true },
  auto_retopo: { path: '/meshes/auto-retopo', sse: true },
  repair: { path: '/meshes/repair', sse: true },
  convert_fbx: { path: '/meshes/convert', sse: true, format: 'fbx' },
  auto_rig: { path: '/meshes/rig', sse: true },
  optimize: { path: '/meshes/optimize', sse: false },
  pivot: { path: '/meshes/pivot', sse: false }
};

// Typed option shapes for the parameter-heavy tools. These mirror the Python
// service's Pydantic models 1:1 (python-server/app/schemas.py) — same keys,
// ranges, and defaults — so an MCP client sees every knob with its bounds and
// default instead of an opaque options blob. Keep them in sync with schemas.py
// and the panel defaults in src/pages/MeshEditorPage.jsx.
const AUTO_UV_OPTIONS = {
  // segmentation
  max_cone_deg: z.number().min(1).max(180).default(50).describe('Normal-cone cap (deg). Higher = fewer, more distorted charts.'),
  sharp_weight: z.number().min(0).max(1).default(0.35).describe('How strongly sharp edges attract seams.'),
  min_faces: z.number().int().min(1).max(100000).default(20).describe('Charts smaller than this are dissolved into neighbours.'),
  min_area_frac: z.number().min(0).max(1).default(0.004).describe('Min chart area as a fraction of total surface area.'),
  fold_cap_deg: z.number().min(1).max(180).default(88).describe('Dihedral fold cap that forces a seam.'),
  // refinement (LSCM-validated chart merge)
  refine: z.boolean().default(true).describe('Run the LSCM-validated chart-merge pass (off = faster, more charts).'),
  refine_target_faces: z.number().int().min(1).max(100000).default(80).describe('Charts below this face count are merge candidates.'),
  refine_ad_thresh: z.number().min(1).max(10).default(1.32).describe('Max angle-distortion ratio a merge may introduce.'),
  // parameterization
  method: z.enum(['auto', 'lscm', 'arap', 'planar']).default('auto').describe('Per-chart flattening method.'),
  arap_iters: z.number().int().min(0).max(100).default(4).describe('As-rigid-as-possible iterations (0 = LSCM/planar only).'),
  // packing
  resolution: z.number().int().min(64).max(8192).default(1024).describe('Atlas resolution used to size padding (px). Typical values: 256/512/1024/2048/4096/8192.'),
  padding_texels: z.number().int().min(0).max(64).default(4).describe('Inter-island padding in texels.'),
  pack_shapes: z.boolean().default(true).describe("Pack islands by their real outline so they nest into each other's notches (~10-15% more texels per island than box packing, a few seconds more). false = box packing."),
  fill_space: z.boolean().default(false).describe('Let smaller islands grow (up to 2x) into the space the biggest leave free: better texture use, but texel density then differs between islands. Slower.'),
  diagonal_islands: z.boolean().default(false).describe('Let a long island that spans the atlas (a staff, a spear, a belt) lie diagonally when that lets every island scale up. Needs pack_shapes; false = every island stays axis-aligned.'),
  // topology repair
  weld: z.boolean().default(true).describe('Proximity-weld coincident verts before unwrapping (stitches shattered shells).'),
  weld_tol_frac: z.number().min(0).max(1).default(0.1).describe('Weld tolerance as a fraction of median edge length.'),
  // shading
  preserve_normals: z.boolean().default(true).describe("Carry the input mesh's own vertex normals through the unwrap, so shading is unchanged. Turn off to rebuild them from the geometry."),
  normal_smooth_deg: z.number().min(0).max(180).default(180).describe('Smoothing angle used only when normals are rebuilt (no input normals, or preserve off): edges sharper than this stay hard. 180 = fully smooth, 0 = fully faceted.'),
  // seam placement
  hide_seams: z.boolean().default(true).describe('Price seams by visibility (ray-cast occlusion + concavity) so borders and cuts move into creases and hidden places.'),
  hide_strength: z.number().min(0).max(4).default(1).describe('How much more a seam costs on visible surface than in a hidden crease. 0 = only length and sharpness matter.'),
  refine_borders: z.boolean().default(true).describe('Move every chart border onto the cheapest route near it (min-cut): shorter, straighter seams on creases/hidden edges. Moves that would flatten worse are refused.'),
  border_rings: z.number().int().min(1).max(16).default(4).describe('How many face rings either side of a border it may move.'),
  rejoin: z.boolean().default(true).describe('After flattening, re-join neighbouring islands wherever the union still flattens cleanly: far fewer islands and seams for a little more distortion.'),
  rejoin_limit: z.number().min(1.05).max(3).default(1.45).describe('Shear a re-joined island may reach (95th-percentile stretch ratio). Higher = fewer islands, more distortion.'),
  absorb_ribbons: z.boolean().default(true).describe('Lay thin strip islands (chamfers, cuffs) back onto the island they border, without re-flattening.'),
  relax_creases: z.boolean().default(true).describe('Open the sharp creases of badly stretched islands (or split smooth ones in two) so they relax.'),
  straighten_seams: z.boolean().default(false).describe('Re-route chart borders with a cost on turning. Helps on quad-based meshes; little effect on triangulated AI meshes.'),
  character_rescue: z.boolean().default(true).describe('On organic models whose layout came out sheared or fragmented, also try cutting it like a character (limbs at the joints, front from back) and keep the better result.'),
  unroll_bands: z.boolean().default(true).describe('Lay bands of revolution (treads, pipes, cans) out as exact rectangles.'),
  stack_repeats: z.boolean().default(false).describe('Give rigid copies and rotational repeats their master\'s UVs (stacked). Stacked copies cannot be painted differently.'),
  symmetry: z.boolean().default(false).describe('Find the mirror plane and keep a seam down it (needs a mesh whose triangles are mirrored, e.g. symmetric retopology).'),
  orient_up: z.enum(['off', 'x', 'y', 'z']).default('off').describe('Turn every island so this world axis points up the texture (for tiling materials); packing then keeps island orientation.'),
  ensure_disks: z.boolean().default(true).describe('Cut charts that are not a disk (tubes, closed shells, handles, plates with holes that flatten badly) so they flatten without folding.')
};

const AUTO_RETOPO_OPTIONS = {
  // target
  target_faces: z.number().int().min(50).max(5_000_000).default(6000).describe('Approximate face budget of the output (never above it; may land up to ~10% under).'),
  quads: z.boolean().default(false).describe('Quad-dominant output (AutoRemesher): edge loops that follow the shape. The triangle result is built too and kept instead when the quads fail the guard (open/non-manifold edges, extra pieces, under 85% quads, or more than quad_max_cost % detail lost) - thin parts such as walls, branches and leaves usually do. stats.tool.quad reports applied/reason, quad count and irregular-vertex %. Mirror is skipped. The GLB stores each quad as two adjacent triangles.'),
  // base generation (watertight shell)
  watertight: z.boolean().default(true).describe('Build a unified voxel shell (robust to messy input) vs. remesh the surface directly (keeps open boundaries).'),
  shell_resolution: z.number().int().min(16).max(1024).default(256).describe('Voxel grid cells along the longest bbox axis (watertight only).'),
  shell_close_iter: z.number().int().min(0).max(20).default(1).describe('Morphological closing iterations to bridge cracks (watertight only).'),
  shell_smooth: z.number().min(0).max(5).default(0.4).describe('Gaussian sigma (voxels) on the SDF; kills voxel ripple, lower = crisper (watertight only). 0.4 suits characters, creatures and vegetation; raise toward 1.4 for hard-surface architecture, where flat walls are what voxel staircase shows on.'),
  shell_taubin: z.number().int().min(0).max(100).default(10).describe('Taubin polish steps on the dense shell, 0 disables (watertight only).'),
  shell_samples_per_pitch: z.number().min(1).max(8).default(2).describe('Surface sampling density; >=2 guarantees gap-free voxel coverage (watertight only).'),
  max_memory_gb: z.number().min(0).max(128).default(4).describe('Auto-lower shell resolution to fit this budget, 0 disables (watertight only).'),
  // clean topology (field-adaptive isotropic remeshing)
  smart_density: z.boolean().default(true).describe('Importance-aware face budget: more faces on hands, head and other extremities found by the shape skeleton, the rest spent as smart_engine decides. adaptive, remesh_iters, feature_deg and calibrate_passes apply only when it is false (the classic uniform remesh + decimation).'),
  smart_engine: z.enum(['qem', 'hardsurface', 'remesh']).default('qem').describe("Smart density style. 'hardsurface' (Hard surface): meshoptimizer keeping original vertices - flat panels become a few long triangles, box edges stay crisp (vehicles, props, buildings); can leave spikes on thin cloth. 'qem' (Game low poly): importance-weighted quadric decimation - big flat faces on flat areas, edges kept on sharp creases, each vertex placed where it best fits; the most faithful result, some long thin triangles. 'remesh' (Even triangles): the C++ adaptive remesher - evenly shaped triangles stretched along flat directions, every vertex on the surface; for sculpting / subdivision / simulation, a little less faithful, falls back to the classic remesh when the budget is out of reach."),
  adaptive: z.boolean().default(true).describe('Curvature-adaptive density (more faces where the surface bends). Classic remesh only.'),
  remesh_iters: z.number().int().min(1).max(100).default(5).describe('Isotropic remesh iterations.'),
  feature_deg: z.number().min(0).max(180).default(30).describe('Crease angle preserved as a feature.'),
  calibrate_passes: z.number().int().min(0).max(10).default(1).describe('Extra full remesh passes allowed when the first lands more than ~10% under target_faces (the edge length is re-derived; nothing else changes). 0 disables.'),
  // hard-surface / detail preservation
  preserve_features: z.boolean().default(false).describe('Hard-surface mode: keep sharp creases crisp, skip smoothing/projection.'),
  feature_angle: z.number().min(0).max(180).default(25).describe('Crease angle (deg) treated as a hard edge when preserve_features is on.'),
  // silhouette projection
  project: z.boolean().default(true).describe('Project the remesh back onto the original surface.'),
  project_iters: z.number().int().min(0).max(100).default(10).describe('Projection iterations.'),
  relax_strength: z.number().min(0).max(1).default(0.4).describe('Tangential relaxation factor per iteration.'),
  // mirror-symmetric output
  mirror: z.enum(['off', 'auto', 'x', 'y', 'z']).default('off').describe("Keep one half of the result and reflect it onto the other so both sides share the same edge flow (mirrored weight painting, Auto UV's symmetry seam). 'auto' picks the most symmetric axis. The outcome (applied or skipped, axis, detail cost) is reported in the stats under tool.mirror."),
  mirror_max_cost: z.number().min(0).max(1000).default(10).describe('Keep the unmirrored result when mirroring raises the distance to the original by more than this percent (the model is not symmetric enough). Raise to force the mirror.'),
  // quad remeshing (only when quads is true)
  quad_adaptivity: z.number().min(0).max(1).default(1).describe('Quad size follows curvature: 0 = uniform, 1 = smaller quads where it bends.'),
  quad_anisotropy: z.number().min(0).max(1).default(1).describe('Quad elongation: 0 = square, 1 = stretched along the flatter direction (long on tubes and ridges).'),
  quad_sharp_angle: z.number().min(30).max(180).default(90).describe('Dihedral angle (deg) treated as a crease the quad edges follow.'),
  quad_calibrate_passes: z.number().int().min(0).max(5).default(2).describe('Re-runs allowed to land the quad count near target_faces / 2 (the remesher undershoots by 25-57% on the first run).'),
  quad_max_cost: z.number().min(0).max(1000).default(25).describe('Keep the triangles when the quads raise the mean distance to the original by more than this percent.'),
  // compute backend (shell stage only)
  device: z.enum(['auto', 'cpu', 'cuda']).default('auto').describe("Shell-stage compute backend: 'auto' uses an NVIDIA GPU (CuPy) when available and falls back to CPU; 'cpu' forces CPU; 'cuda' forces GPU (errors if unavailable). Other stages always run on CPU."),
  // misc
  seed: z.number().int().min(0).default(0).describe('RNG seed for reproducibility.')
};

// Mirrors RepairOptions in python-server/app/schemas.py.
const REPAIR_OPTIONS = {
  method: z.enum(['remove', 'split']).default('remove').describe("How to resolve non-manifold edges. 'remove' deletes the offending faces (small holes can then be closed); 'split' detaches the sheets, keeping all faces but leaving boundary edges."),
  preserve_uv: z.boolean().default(true).describe('Repair surgically so UVs (and therefore the texture) survive: only the faces forming the defect are touched. Turn off to fall back to the pymeshlab rebuild, which is more aggressive on badly broken meshes but welds across UV seams and DISCARDS ALL UVs.'),
  close_holes: z.boolean().default(true).describe('Close the small holes that face removal opens (also runs a trimesh fill pass).'),
  max_hole_size: z.number().int().min(0).max(5000).default(30).describe('Largest hole (in boundary edges) to close; bigger openings are left intact.'),
  weld: z.boolean().default(true).describe('Weld coincident vertices by position before repairing. Ignored when preserve_uv is on — welding is what destroys UV seams.'),
  remove_small_pieces: z.boolean().default(false).describe('First delete every floating piece with fewer than min_piece_faces faces (the crumbs AI generators scatter around a model). Whole pieces only, so UVs survive; the biggest piece is always kept.'),
  min_piece_faces: z.number().int().min(1).max(1000000).default(20).describe('Pieces with fewer faces than this are removed when remove_small_pieces is on.')
};

// Mirrors ConvertOptions in python-server/app/schemas.py.
const CONVERT_OPTIONS = {
  preset: z.enum(['unity', 'unreal', 'generic']).default('generic').describe("Target engine. 'unity'/'generic' write a meters file with scale-1 transforms; 'unreal' bakes the scene to centimetres."),
  unreal_scale_mode: z.enum(['bake', 'units']).default('bake').describe("Unreal only. 'bake' rescales mesh/armature/animation data x100 to native centimetres; 'units' keeps metres and relies on UE's 'Convert Scene Unit' import option."),
  bake_fps: z.number().int().min(1).max(120).default(30).describe('Frame rate animation takes are baked at.'),
  anim_simplify: z.number().min(0).max(10).default(1).describe('Baked curve simplification (0 = lossless, larger = smaller files).')
};

// Mirrors DEFAULT_AUTO_RIG_OPTIONS / AutoRigParameterFields in the frontend —
// the rigging service is a separate stack (SkinTokens/TokenRig) with no shared
// schema file, so the panel's ranges are the contract.
const AUTO_RIG_OPTIONS = {
  rename_bones: z.enum(['mixamo', 'ue5', 'bird', 'dragon', 'fox', 'horse', 'kaiju', 'shark', 'snake', 'spider', 'original']).default('mixamo').describe('Rename the generated bones to a standard convention for retargeting. "mixamo"/"ue5" are humanoid; the animal names match the mesh2motion reference rigs the Animations tab retargets from, so pick the one for the creature you modelled.'),
  use_transfer: z.boolean().default(true).describe('Transfer the rig onto the ORIGINAL mesh, keeping its texture and scale. Recommended — with this off the result is the service\'s own remeshed proxy.'),
  use_postprocess: z.boolean().default(false).describe('Voxel-skin postprocess: clean up skin weights to reduce bleed across disconnected parts.'),
  keep_loaded: z.boolean().default(true).describe('Keep the rig model in (GPU) memory for fast repeat rigs.'),
  top_k: z.number().int().min(1).max(200).default(5).describe('Top-k sampling for the bone-token model.'),
  top_p: z.number().min(0.1).max(1).default(0.95).describe('Nucleus (top-p) sampling.'),
  temperature: z.number().min(0.1).max(2).default(0.7).describe('Sampling temperature. Lower stays nearer the prior the model was trained on.'),
  repetition_penalty: z.number().min(0.5).max(3).default(1.1).describe('Repetition penalty, kept almost off on purpose: the tokens it penalises are quantised joint COORDINATES, and a hand has to reuse the same few bins, so a real penalty here is what makes a rig come back without fingers.'),
  num_beams: z.number().int().min(1).max(20).default(15).describe('Beam-search width.'),
  length_penalty: z.number().min(0.5).max(3).default(2).describe('Beam-search length preference: above 1.0 favours skeletons with MORE bones, which is the knob for a rig that comes back stopping short of the fingers or the tail. Needs num_beams above 1.')
};

// gltfpack (meshoptimizer) simplification. Runs in the Node backend, not the
// Python service. Two separate things stop a mesh short of simplify_ratio and
// they want different fixes: simplify_error (the surface-deviation cap, and the
// one that binds first on most meshes) is free to raise, while
// allow_seam_breaking reaches the target by welding attribute seams, which
// reassigns normals and UVs and needs a re-bake or re-unwrap afterwards.
const OPTIMIZE_OPTIONS = {
  simplify_ratio: z.number().min(0.01).max(1).default(0.5).describe('Target fraction of the original triangle count (0.5 = half). 1 leaves the mesh untouched. Ignored when target_faces is set.'),
  target_faces: z.number().int().min(1).optional().describe('Target triangle COUNT instead of a ratio — turned into a ratio against the input mesh, so one value means the same thing on every mesh. A mesh already at or below it is not reduced. Wins over simplify_ratio; stats.target_faces echoes it.'),
  simplify_error: z.number().min(0.001).max(1).default(0.05).describe("How far the simplifier may move the surface, as a fraction of the mesh size (gltfpack's -se). This is normally what caps a reduction, NOT the UV seams: raising it reaches the target while leaving normals and UVs untouched, so try it before allow_seam_breaking. gltfpack's own default is 0.01; this defaults to 0.05. Values near 1 can collapse the mesh entirely, which is refused rather than saved."),
  allow_seam_breaking: z.boolean().default(false).describe('Let the simplifier weld vertices sitting on an attribute (UV or normal) seam. Off (default) preserves the mapping and the hard edges but caps how far a seam-heavy mesh can reduce — check stats.seam_limited. On reaches the target but reassigns UVs and normals, so re-unwrap or re-bake afterwards.'),
  permissive: z.boolean().default(false).describe("gltfpack's -sp: collapse across attribute discontinuities while still choosing by quality. Measured as a no-op on every mesh tested, so it is offered but not relied on. Only applies when allow_seam_breaking is on."),
  aggressive: z.boolean().optional().describe("gltfpack's -sa: hit the ratio regardless of quality. The only thing that breaks a genuine seam floor, and the most destructive — it rebuilds the vertex set, so hard edges smooth over and the texture scrambles. Defaults to following allow_seam_breaking; set false to keep shading intact and accept a coarser mesh."),
  lock_border: z.boolean().default(false).describe('Pin vertices on an open edge so a mesh that is one piece of a larger set does not pull away from its neighbours at the shared edge. Costs some reduction.')
};

// Mirrors InspectOptions in python-server/app/schemas.py. These budgets are what
// turn a raw measurement into pass/warn/fail — a hero prop and a background rock
// disagree about every one of them.
const INSPECT_OPTIONS = {
  tri_budget: z.number().int().min(1).max(100_000_000).default(50_000).describe('Triangle budget. Over it warns; 2x over fails.'),
  texture_resolution: z.number().int().min(16).max(16384).default(2048).describe('Atlas resolution texel density is measured against (px).'),
  max_material_count: z.number().int().min(1).max(1000).default(4).describe('Material count above which the asset costs extra draw calls.'),
  uv_overlap_grid: z.number().int().min(64).max(4096).default(512).describe('Raster grid used to estimate UV island overlap (px).'),
  uv_scan_max_faces: z.number().int().min(1000).max(2_000_000).default(60_000).describe('Face cap for the UV overlap raster; bigger meshes are sampled.'),
  max_extent: z.number().gt(0).default(50).describe('Largest bbox dimension expected, in metres (bigger suggests a cm/mm unit mix-up).'),
  min_extent: z.number().gt(0).default(0.01).describe('Smallest bbox dimension expected, in metres.'),
  expect_ground_pivot: z.boolean().default(false).describe('Check that the mesh sits on Y=0 with its pivot at the origin (props/characters). Fix a failure with move_mesh_pivot.')
};

// Mirrors BakeOptions in python-server/app/schemas.py.
const BAKE_OPTIONS = {
  maps: z.array(z.enum(['normal', 'ao', 'base_color', 'roughness', 'metallic'])).min(1).default(['normal', 'ao']).describe("Which passes to bake. 'normal' carries the lost silhouette detail, 'ao' the contact shadow, 'base_color' transfers the source texture, and 'roughness'/'metallic' resample the source's PBR channels onto the new UVs. When two or more of ao/roughness/metallic are baked they are ALSO returned packed into one R/G/B 'orm' texture, which is the form glTF expects."),
  resolution: z.number().int().min(64).max(8192).default(2048).describe('Output map resolution (px). Cost scales with the square of this.'),
  samples: z.number().int().min(1).max(512).default(8).describe('Cycles samples. Only the AO pass is noisy enough to need more than a few.'),
  cage_extrusion: z.number().min(0).max(10).default(0).describe('How far to push the ray origins out along the low-poly normals, in metres. Too small misses detail that sticks out; too large catches surfaces from the other side. 0 scales it to the mesh (2% of its bbox diagonal), which is right far more often than any fixed distance.'),
  max_ray_distance: z.number().min(0).max(10).default(0).describe('Ray length limit in metres (0 = unlimited).'),
  margin: z.number().int().min(0).max(64).default(8).describe('Texels of island dilation, so filtering cannot sample the empty gutter and bleed seams into the surface.'),
  align_source: z.boolean().default(true).describe('Put the source into the same space as the target before baking. A bake casts rays from the target onto the source, so a source that sits elsewhere returns BLANK texels wherever the two stop overlapping — and one pivot move between producing the target and picking the source is enough to cause it. Re-centres a source that is the same size as the target, and rescales one whose bounding box is the target box times the SAME factor — the case you get when the low-poly was simplified outside the Mesh Editor while the textured high-poly came back normalised to a unit box. One axis may come up SHORT on the target (the simplification dropped a chimney or a tip); the other two then set the factor and that axis is lined up by whichever end still matches (stats.alignment.trimmed_axes / anchors). Every candidate placement is scored by how much of the target surface it brings the source within reach of, and the source only moves when that improves. A source whose axes disagree about the factor any other way is a different object and is never moved; that case is reported in stats.alignment (mode "skipped-scale", with the per-axis ratios) instead.'),
  require_overlap: z.number().min(0).max(1).default(0.5).describe("Refuse the bake when, after alignment, less than this fraction of the target's surface has the source within reach (twice the cage extrusion; stats.alignment.overlap). Fails in seconds instead of spending minutes of ray casting to return blank maps. 0 disables the check.")
};

// Mirrors CollisionOptions in python-server/app/schemas.py.
const COLLISION_OPTIONS = {
  method: z.enum(['convex_hull', 'decomposition', 'box', 'sphere']).default('convex_hull').describe("Hull strategy. 'convex_hull'/'box'/'sphere' are single primitives and instantaneous; 'decomposition' runs CoACD to approximate a concave shape with several convex parts — the shape an engine actually wants for anything with a cavity — but costs tens of seconds regardless of triangle count."),
  max_hulls: z.number().int().min(1).max(256).default(16).describe('Upper bound on parts produced by the decomposition.'),
  threshold: z.number().min(0.01).max(1).default(0.25).describe('CoACD concavity threshold. Lower = more parts, tighter fit, much slower.'),
  input_faces: z.number().int().min(0).max(1_000_000).default(1000).describe('Decimate the mesh to this many faces before decomposing. A collider needs volume, not surface detail (0 disables).'),
  max_hull_vertices: z.number().int().min(4).max(255).default(64).describe('Per-hull vertex budget — the limit physics engines actually impose (PhysX caps at 255).'),
  resolution: z.number().int().min(100).max(10000).default(1000).describe("CoACD sampling resolution (CoACD's own default is 2000)."),
  mcts_nodes: z.number().int().min(2).max(40).default(6).describe("CoACD search width (CoACD's own default is 20)."),
  mcts_iterations: z.number().int().min(10).max(500).default(40).describe("CoACD search iterations (CoACD's own default is 150)."),
  mcts_max_depth: z.number().int().min(1).max(7).default(2).describe("CoACD search depth (CoACD's own default is 3)."),
  preprocess_resolution: z.number().int().min(20).max(200).default(50).describe('CoACD manifold preprocessing resolution.'),
  seed: z.number().int().min(0).default(0).describe('RNG seed for reproducible decompositions.')
};

// ---------------------------------------------------------------------------
// Shared plumbing

// Fetch a project mesh asset's bytes plus the name to send them under.
async function loadMeshAsset(api, projectId, assetId) {
  const asset = await findProjectAsset(api, projectId, assetId);
  const assetFile = asset.filename || asset.filePath;
  const buffer = await api.fetchAssetBuffer(assetFile);
  return { asset, buffer, fileName: path.basename(String(assetFile)) || 'mesh.glb' };
}

function meshBlob(buffer) {
  return new Blob([buffer], { type: 'model/gltf-binary' });
}

// Save a mesh buffer as a new version of (or a replacement for) an existing asset.
async function saveMeshVersion(api, asset, buffer, { saveMode = 'version', name, format = 'glb' } = {}) {
  const form = new FormData();
  form.append('assetId', String(asset.id));
  form.append('filePath', '');
  form.append('name', name || asset.name || 'Mesh');
  form.append('saveMode', saveMode);
  form.append('meshFile', meshBlob(buffer), `mesh.${format}`);
  return api.apiForm('POST', '/meshes/editor/save', form);
}

// Save a buffer as a brand-new project asset. Used where the result is a
// SIBLING of the source rather than a newer take on it — collision hulls and
// baked texture maps are their own assets, not versions of the render mesh.
async function saveNewAsset(api, projectId, buffer, { fileName, name, type, mime }) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), fileName);
  form.append('projectId', String(projectId));
  form.append('type', type);
  if (name) form.append('name', name);
  form.append('metadata', JSON.stringify({}));
  return api.apiForm('POST', '/assets/upload', form);
}

// Write files into an absolute folder on the host machine. /export/mesh is
// content-agnostic — it takes any buffers — so LOD chains, hull GLBs, and baked
// PNGs all go out through it.
async function writeFilesToFolder(api, folder, files) {
  const form = new FormData();
  form.append('folder', folder);
  for (const file of files) {
    form.append('files', new Blob([file.buffer]), file.name);
  }
  return api.apiForm('POST', '/export/mesh', form);
}

function baseNameOf(asset) {
  return String(asset?.name || 'Mesh').replace(/\.[^.]*$/, '');
}

// Core runner shared by run_mesh_tool and the typed per-operation tools: load
// the asset, run the operation (SSE-streamed or synchronous), and save the
// result as a new version (or replace / write FBX to disk).
async function runMeshOperation(api, notifyMutation, args, extra) {
  const { projectId, assetId, operation, options = {}, saveMode = 'version', name, targetFolder } = args;
  const op = OPERATIONS[operation];
  const reportProgress = createProgressReporter(extra);

  const { asset, buffer: meshBuffer, fileName } = await loadMeshAsset(api, projectId, assetId);
  await reportProgress(5, 100, `Loaded ${asset.name || 'mesh'} — running ${operation}`);

  const form = new FormData();
  form.append('meshFile', meshBlob(meshBuffer), fileName);
  form.append('options', JSON.stringify(options));

  let resultBuffer;
  let stats;
  let outFormat = 'glb';

  if (op.sse) {
    form.append('format', op.format || 'glb');
    const done = await api.apiFormSse(op.path, form, evt => {
      const frac = Number(evt?.frac);
      reportProgress(
        Number.isFinite(frac) ? Math.round(5 + frac * 85) : 50,
        100,
        evt?.message || evt?.stage || `Running ${operation}`
      );
    });
    resultBuffer = Buffer.from(done.mesh_b64, 'base64');
    stats = done.stats || null;
    outFormat = done.format || op.format || 'glb';
  } else {
    const done = await api.apiForm('POST', op.path, form);
    resultBuffer = Buffer.from(done.mesh_b64, 'base64');
    stats = done.stats || null;
  }

  await reportProgress(92, 100, 'Saving result');

  // FBX conversion is an export, not an editable asset — write it to disk.
  if (operation === 'convert_fbx') {
    if (!targetFolder) throw new Error('convert_fbx requires targetFolder (absolute folder to write the .fbx into).');
    const fbxName = `${(name || asset.name || 'mesh').replace(/\.[^.]*$/, '')}.fbx`;
    const written = await writeFilesToFolder(api, targetFolder, [{ buffer: resultBuffer, name: fbxName }]);
    await reportProgress(100, 100, 'FBX written');
    return { operation, stats, ...written };
  }

  // The pivot is already where it was asked to be: the backend echoed the input
  // bytes, so saving a byte-identical "new version" would be noise.
  if (operation === 'pivot' && stats && stats.moved === false) {
    await reportProgress(100, 100, 'Pivot already in place');
    return { operation, stats, savedAsset: null, note: 'The pivot was already in place, so no new version was saved.' };
  }

  const savedAsset = await saveMeshVersion(api, asset, resultBuffer, {
    saveMode,
    name: name || `${asset.name || 'Mesh'} (${operation.replace(/_/g, ' ')})`,
    format: outFormat
  });

  notifyMutation(projectId);
  await reportProgress(100, 100, 'Done');
  const savedId = savedAsset?.asset?.id ?? savedAsset?.id;
  return {
    operation,
    stats,
    savedAsset: withAssetUrls(api, savedAsset),
    ...(savedId && savedId !== asset.id ? { version: { assetId: savedId, sourceAssetId: asset.id } } : {})
  };
}

// The asset's rig profile (labels/facing corrections), when it has one.
async function readRigProfile(api, assetId) {
  try {
    const record = await api.apiJson('GET', '/assets/record', { query: { assetId } });
    const meta = typeof record?.metadata === 'string' ? JSON.parse(record.metadata || '{}') : (record?.metadata || {});
    return meta?.rigProfile || null;
  } catch {
    return null;
  }
}

function imageAndJson(png, payload) {
  return {
    content: [
      ...(png ? [{ type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' }] : []),
      { type: 'text', text: JSON.stringify(payload, null, 2) }
    ]
  };
}

function errorResult(err) {
  const cause = err?.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
  return { isError: true, content: [{ type: 'text', text: `${String(err?.message || err)}${cause}` }] };
}

export function registerMeshToolTools(server, { api, notifyMutation }) {
  const meshTarget = {
    projectId: z.number().int(),
    assetId: z.number().int().describe('Mesh asset id (from list_assets)')
  };
  const saveFields = {
    saveMode: z.enum(['version', 'replace']).default('version').describe('Save the result as a new version (default) or replace the asset file'),
    name: z.string().optional().describe('Name for the saved result')
  };

  server.registerTool('run_mesh_tool', {
    title: 'Run mesh tool',
    description: 'Run a local mesh-processing tool on a project mesh asset and save the result. Operations: auto_uv (UV unwrap), auto_retopo (retopology), repair (fix non-manifold geometry), auto_rig (skeleton + skin weights), optimize (gltfpack simplification), convert_fbx (GLB→FBX via headless Blender; requires targetFolder), pivot (move the pivot to the ground or the bbox centre). NOTE: every one of these has a dedicated tool that documents and validates its options — auto_uv_mesh, auto_retopo_mesh, repair_mesh, auto_rig_mesh, optimize_mesh, convert_mesh_fbx, move_mesh_pivot — prefer those. Here the options ride along as a free-form object and unset keys fall back to service defaults. Requires the Python mesh-tools service (auto_uv/auto_retopo/repair/convert_fbx) or rigging service (auto_rig) to be running — in the desktop app start them from Settings. Results save as a new version of the asset by default.',
    inputSchema: {
      ...meshTarget,
      operation: z.enum(['auto_uv', 'auto_retopo', 'repair', 'auto_rig', 'optimize', 'convert_fbx', 'pivot']),
      options: z.record(z.string(), z.any()).default({}).describe('Operation options (e.g. {simplify_ratio: 0.5} for optimize, {preset: "unity"} for convert_fbx, {mode: "ground_pivot"} for pivot). See the dedicated tools for the full option list of each.'),
      ...saveFields,
      targetFolder: z.string().optional().describe('convert_fbx only: absolute folder to write the .fbx file into')
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, args, extra)));

  server.registerTool('auto_uv_mesh', {
    title: 'Auto UV unwrap',
    description: 'UV-unwrap a project mesh asset with the Python mesh-tools service (:8200) and save the result as a new version. Every autouv.unwrap() parameter is exposed under `options` with its range and default — set the ones you need; omitted keys use the documented default. Streams progress. Requires the Python mesh-tools service running (start it from Settings in the desktop app).',
    inputSchema: {
      ...meshTarget,
      options: z.object(AUTO_UV_OPTIONS).default({}).describe('Auto UV unwrap parameters. Any subset may be set; unset keys use their default.'),
      ...saveFields
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, { ...args, operation: 'auto_uv' }, extra)));

  server.registerTool('auto_retopo_mesh', {
    title: 'Auto retopology',
    description: 'Rebuild clean topology on a project mesh asset with the Python mesh-tools service (:8200) and save the result as a new version. Every autoretopo.RetopoConfig field is exposed under `options` with its range and default — set the ones you need; omitted keys use the documented default. The shell_* options apply only when watertight=true. Streams progress. Requires the Python mesh-tools service running (start it from Settings in the desktop app). Retopology DELETES the surface detail it smooths away — follow it with bake_mesh_maps against the original mesh to capture that detail as a normal map.',
    inputSchema: {
      ...meshTarget,
      options: z.object(AUTO_RETOPO_OPTIONS).default({}).describe('Auto retopology parameters. Any subset may be set; unset keys use their default.'),
      ...saveFields
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, { ...args, operation: 'auto_retopo' }, extra)));

  server.registerTool('repair_mesh', {
    title: 'Repair mesh topology',
    description: 'Fix non-manifold geometry on a project mesh asset with the Python mesh-tools service (:8200) — weld coincident verts, drop duplicate/degenerate faces, then remove or split the offending faces and optionally seal the small holes that opens. Targeted cleanup that does NOT rebuild the topology (use auto_retopo_mesh for that). Keep preserve_uv on to save the texture mapping. Streams progress; saves as a new version.',
    inputSchema: {
      ...meshTarget,
      options: z.object(REPAIR_OPTIONS).default({}).describe('Repair parameters. Any subset may be set; unset keys use their default.'),
      ...saveFields
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, { ...args, operation: 'repair' }, extra)));

  server.registerTool('auto_rig_mesh', {
    title: 'Auto rig',
    description: 'Generate a skeleton and skin weights for a project mesh asset with the rigging service (SkinTokens/TokenRig, :8300) and save the rigged mesh as a new version. Works best on a single connected humanoid/creature in a roughly A- or T-pose. Keep rename_bones on "mixamo" if the rig will drive retargeted animations. Streams progress. Requires the rigging service running (start it from Settings in the desktop app) — it needs a GPU/ML stack, so it is a heavier dependency than the mesh-tools service.',
    inputSchema: {
      ...meshTarget,
      options: z.object(AUTO_RIG_OPTIONS).default({}).describe('Auto Rig parameters. Any subset may be set; unset keys use their default.'),
      ...saveFields
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, { ...args, operation: 'auto_rig' }, extra)));

  server.registerTool('optimize_mesh', {
    title: 'Optimize / simplify mesh',
    description: 'Simplify a project mesh asset with the bundled gltfpack (meshoptimizer) binary and save the result as a new version. Runs in the app backend, so it needs no Python service. IMPORTANT: the requested ratio is often NOT met — always read stats.seam_limited and stats.achieved_ratio rather than assuming it was. When it falls short, raise simplify_error first (it is the cap that binds on most meshes, and it costs nothing in normals or UVs); only reach for allow_seam_breaking if the mesh still will not budge, because that welds attribute seams and reassigns both UVs and normals. To simplify AND keep the look, bake_mesh_maps the original detail onto the result afterwards. For a whole LOD chain use generate_lods instead.',
    inputSchema: {
      ...meshTarget,
      options: z.object(OPTIMIZE_OPTIONS).default({}).describe('Simplification parameters.'),
      ...saveFields
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, { ...args, operation: 'optimize' }, extra)));

  server.registerTool('convert_mesh_fbx', {
    title: 'Convert mesh to FBX',
    description: 'Convert a project mesh asset to FBX with headless Blender (Python mesh-tools service) and write it into an absolute folder on this machine. Preserves the skeleton and writes one animation take per clip. The preset tunes the file for the target engine\'s import pipeline. This is an EXPORT — the FBX is written to disk, not saved back as an asset. For a plain GLB copy use export_mesh.',
    inputSchema: {
      ...meshTarget,
      targetFolder: z.string().min(1).describe('Absolute folder to write the .fbx into'),
      options: z.object(CONVERT_OPTIONS).default({}).describe('FBX conversion parameters.'),
      name: z.string().optional().describe('Base name for the .fbx (defaults to the asset name)')
    }
  }, toolHandler((args, extra) => runMeshOperation(api, notifyMutation, { ...args, operation: 'convert_fbx' }, extra)));

  server.registerTool('move_mesh_pivot', {
    title: 'Move mesh pivot',
    description: 'Move a project mesh asset\'s pivot to where an engine expects it, and save the result as a new version. "ground_pivot" drops the mesh onto Y=0 centred on X/Z — a prop that snaps to the floor when placed; "centre_pivot" puts the bounding-box centre on the origin, so the asset rotates about itself. This is the fix for an inspect_mesh pivot failure. Runs in the app backend with no service dependency, and edits the glTF node graph only, so skins, animations, and textures are preserved and any rig moves with the mesh. When the pivot is already in place nothing is saved and the response says so.',
    inputSchema: {
      ...meshTarget,
      mode: z.enum(['ground_pivot', 'centre_pivot']).default('ground_pivot').describe('Where to put the pivot: on the ground under the mesh, or at the bounding-box centre.'),
      ...saveFields
    }
  }, toolHandler((args, extra) => runMeshOperation(
    api,
    notifyMutation,
    { ...args, operation: 'pivot', options: { mode: args.mode || 'ground_pivot' } },
    extra
  )));

  server.registerTool('transfer_rig', {
    title: 'Transfer rig between meshes',
    description: 'Copy a rigged mesh\'s skeleton and skin weights onto an UNRIGGED mesh of the same character, and save the result as a new version. This is the deterministic alternative to auto_rig_mesh: it needs no GPU and no service, takes seconds, and — because it reuses an existing skeleton rather than generating a new one — it keeps every bone name, correction and saved bone mapping that skeleton already had. Use it for a retopologised or LOD version of an already-rigged asset, or to put the rig back after an edit rebuilt the topology and dropped the weights. Weights are sampled from the nearest point on the source surface (barycentric, then smoothed), so the two meshes MUST be the same character in the same space: a source that merely sits at a different pivot is re-centred automatically, and one that is uniformly larger or smaller (the same character simplified or re-exported in other units) is scaled onto the target as well, with the skeleton — but a source whose axes differ by DIFFERENT factors, or that barely overlaps, is refused rather than producing a rig that binds every vertex to whatever bone faces it. stats.rescaled_by reports the factor applied, 0 when none was. The target\'s materials, images and UVs are preserved byte-for-byte — only the skeleton, a skin, and two vertex attributes are added. Read stats.far_sample_fraction: it is how far the furthest vertex had to reach for its weights, as a fraction of the mesh size, and anything much above 0.05 means the two surfaces are not really the same shape there (a limb the source does not have, usually). NOTE: animations are not carried over by this tool — clips live with the skeleton in the editor and in saved animation files, not in the target\'s glTF.',
    inputSchema: {
      projectId: z.number().int(),
      assetId: z.number().int().describe('Mesh asset id to RIG — the unrigged target. Must not already have a skeleton.'),
      sourceAssetId: z.number().int().describe('Rigged mesh asset id to copy the skeleton and weights FROM. Usually an earlier version of the same asset.'),
      smooth_iters: z.number().int().min(0).max(4).default(2).describe('Averaging passes over the transferred weights. Softens the hard line a sparse mesh picks up where the nearest source point flips from one bone to another; too much washes small parts toward one bone.'),
      ...saveFields
    }
  }, toolHandler(async ({ projectId, assetId, sourceAssetId, smooth_iters = 2, saveMode = 'version', name }, extra) => {
    const reportProgress = createProgressReporter(extra);
    const target = await loadMeshAsset(api, projectId, assetId);
    const source = await loadMeshAsset(api, projectId, sourceAssetId);
    await reportProgress(10, 100, `Transferring the rig from ${source.asset.name || 'the source'}`);

    const form = new FormData();
    form.append('meshFile', meshBlob(target.buffer), target.fileName);
    form.append('sourceFile', meshBlob(source.buffer), source.fileName);
    form.append('options', JSON.stringify({ smooth_iters }));

    const result = await api.apiForm('POST', '/meshes/transfer-rig', form);
    const buffer = Buffer.from(result.mesh_b64, 'base64');
    const stats = result.stats || {};

    await reportProgress(85, 100, 'Saving');
    const saved = await saveMeshVersion(api, target.asset, buffer, { saveMode, name });
    notifyMutation();

    const savedId = saved?.asset?.id ?? saved?.id;
    return {
      ...(savedId && savedId !== target.asset.id ? { version: { assetId: savedId, sourceAssetId: target.asset.id } } : {}),
      assetId: target.asset.id,
      assetName: saved?.asset?.name || target.asset.name,
      sourceAssetId: source.asset.id,
      sourceAssetName: source.asset.name,
      bones: stats.bones,
      bone_names: stats.boneNames,
      vertices_weighted: stats.vertices,
      vertices_missed: stats.missed,
      primitives: stats.primitives,
      // How far the furthest vertex reached for its weights, relative to the
      // mesh — the number that says whether the two surfaces really match.
      far_sample_fraction: stats.farthestFraction,
      far_sample: stats.farSample,
      recentred_by: stats.recentred,
      // The uniform factor the source had to be scaled by to sit on the target,
      // or 0 when it was already the right size.
      rescaled_by: stats.rescaled,
      skipped_source_parts: stats.skippedSourceParts,
      warning: stats.warning,
      saveMode
    };
  }));

  server.registerTool('inspect_mesh', {
    title: 'Game-Ready check',
    description: 'Check a project mesh asset against engine-readiness budgets and return the report — triangle count, UV coverage and overlap, texel density, material/draw-call count, scale sanity, non-manifold geometry, and pivot placement. READ-ONLY: it never modifies the mesh. Each finding carries a pass/warn/fail status and, where one exists, the tool that fixes it (repair_mesh, auto_uv_mesh, auto_retopo_mesh, optimize_mesh, move_mesh_pivot). Set expect_ground_pivot for props and characters. Requires the Python mesh-tools service running.',
    inputSchema: {
      ...meshTarget,
      options: z.object(INSPECT_OPTIONS).default({}).describe('Budgets the check grades against. Any subset may be set; unset keys use their default.')
    },
    annotations: { readOnlyHint: true }
  }, toolHandler(async ({ projectId, assetId, options = {} }) => {
    const { asset, buffer, fileName } = await loadMeshAsset(api, projectId, assetId);
    const form = new FormData();
    form.append('meshFile', meshBlob(buffer), fileName);
    form.append('options', JSON.stringify(options));
    const report = await api.apiForm('POST', '/meshes/inspect', form);

    // The service names each fix by the Mesh Editor mode that resolves it —
    // which an MCP client cannot act on. Translate to the tool that does the
    // same job here, so the report is directly executable.
    const FIX_TOOLS = {
      optimize: { tool: 'optimize_mesh' },
      repair: { tool: 'repair_mesh' },
      autoretopo: { tool: 'auto_retopo_mesh' },
      autouv: { tool: 'auto_uv_mesh' },
      ground_pivot: { tool: 'move_mesh_pivot', args: { mode: 'ground_pivot' } },
      centre_pivot: { tool: 'move_mesh_pivot', args: { mode: 'centre_pivot' } }
    };
    const checks = (report.checks || []).map(check => {
      const mapped = check.fix ? FIX_TOOLS[check.fix] : null;
      return mapped ? { ...check, fixTool: mapped.tool, ...(mapped.args ? { fixArgs: mapped.args } : {}) } : check;
    });

    return { assetId: asset.id, assetName: asset.name, ...report, checks };
  }));

  server.registerTool('bake_mesh_maps', {
    title: 'Bake high-to-low texture maps',
    description: 'Bake a high-poly mesh\'s detail onto a low-poly one and save the resulting texture maps as project IMAGE assets. This is what makes auto_retopo_mesh and optimize_mesh non-destructive: on their own they return clean topology with the detail deleted, and baking captures that detail as a normal map so the low-poly still reads as the high-poly. The low-poly target MUST have UVs — run auto_uv_mesh first if inspect_mesh reports none. When two or more of ao/roughness/metallic are baked, a packed "orm" texture is returned as well (the layout glTF expects). Streams progress; a 2048px bake takes minutes. Requires the Python mesh-tools service running. ALWAYS read stats.coverage — it is the fraction of the target\'s UV layout the rays actually reached, and a bake that hit a fraction of the mesh still returns a full set of plausible-looking PNGs with the rest blank. Anything below ~0.95 means the source does not match the target (check stats.alignment) or the cage extrusion is too small for detail that sticks out. NOTE: this returns the MAPS — attaching them to the mesh\'s material is a Mesh Editor (browser) operation, so over MCP use them as workflow inputs or wire them up in the engine.',
    inputSchema: {
      projectId: z.number().int(),
      assetId: z.number().int().describe('Low-poly mesh asset id — the bake TARGET, which must have UVs'),
      sourceAssetId: z.number().int().describe('High-poly mesh asset id — the detail SOURCE that is sampled'),
      options: z.object(BAKE_OPTIONS).default({}).describe('Bake parameters. Any subset may be set; unset keys use their default.'),
      save: z.boolean().default(true).describe('Save each baked map as a project image asset.'),
      targetFolder: z.string().optional().describe('Also write the baked PNGs into this absolute folder.')
    }
  }, toolHandler(async ({ projectId, assetId, sourceAssetId, options = {}, save = true, targetFolder }, extra) => {
    const reportProgress = createProgressReporter(extra);
    const low = await loadMeshAsset(api, projectId, assetId);
    const high = await loadMeshAsset(api, projectId, sourceAssetId);
    await reportProgress(5, 100, `Baking ${high.asset.name || 'high-poly'} onto ${low.asset.name || 'low-poly'}`);

    const form = new FormData();
    form.append('meshFile', meshBlob(low.buffer), low.fileName);
    form.append('sourceFile', meshBlob(high.buffer), high.fileName);
    form.append('options', JSON.stringify(options));

    const done = await api.apiFormSse('/meshes/bake', form, evt => {
      const frac = Number(evt?.frac);
      reportProgress(
        Number.isFinite(frac) ? Math.round(5 + frac * 85) : 50,
        100,
        evt?.message || evt?.stage || 'Baking'
      );
    });

    const base = baseNameOf(low.asset);
    const maps = Object.entries(done.maps || {}).map(([map, base64]) => ({
      map,
      buffer: Buffer.from(base64, 'base64'),
      fileName: `${base}_${map}.png`
    }));
    if (!maps.length) throw new Error('The bake returned no maps.');

    await reportProgress(92, 100, `Saving ${maps.length} map(s)`);

    const savedAssets = [];
    if (save) {
      for (const item of maps) {
        const saved = await saveNewAsset(api, projectId, item.buffer, {
          fileName: item.fileName,
          name: `${base} (${item.map})`,
          type: 'image',
          mime: 'image/png'
        });
        savedAssets.push(withAssetUrls(api, saved));
      }
      notifyMutation(projectId);
    }

    const written = targetFolder
      ? await writeFilesToFolder(api, targetFolder, maps.map(item => ({ buffer: item.buffer, name: item.fileName })))
      : null;

    await reportProgress(100, 100, 'Done');
    return {
      bakedMaps: maps.map(item => ({ map: item.map, bytes: item.buffer.length })),
      stats: done.stats?.tool || done.stats || null,
      savedAssets,
      written
    };
  }));

  server.registerTool('generate_lods', {
    title: 'Generate LOD chain',
    description: 'Build a level-of-detail chain from a project mesh asset with the bundled gltfpack binary. Each level is simplified from the ORIGINAL mesh, not from the level above it — chaining compounds the error. Ratios are ordered LOD0 → LODn; a ratio of 1 means "the source untouched", so the conventional chain starts with 1. Levels are saved as versions of the asset named "<name> LOD<n>" and/or written to a folder. The same caveats as optimize_mesh apply: read seam_limited on each level, and raise simplify_error before allow_seam_breaking. Runs in the app backend, so no Python service is needed. To keep the silhouette readable at distance, bake_mesh_maps each reduced level against the original.',
    inputSchema: {
      ...meshTarget,
      ratios: z.array(z.number().min(0.01).max(1)).min(1).max(8).default([1, 0.5, 0.25, 0.12]).describe('Triangle-count fractions, ordered LOD0 → LODn. At most 8 levels.'),
      simplify_error: z.number().min(0.001).max(1).default(0.05).describe("Surface-deviation cap (gltfpack's -se), applied to every level. Usually the reason a level stops short of its ratio; raising it reaches the target without touching normals or UVs."),
      allow_seam_breaking: z.boolean().default(false).describe('Let the simplifier weld attribute-seam vertices. Off preserves the texture mapping and the hard edges but caps how far a seam-heavy mesh can reduce.'),
      permissive: z.boolean().default(false).describe("gltfpack's -sp. Only applies when allow_seam_breaking is on; measured as a no-op on every mesh tested."),
      aggressive: z.boolean().optional().describe("gltfpack's -sa, the destructive pass that rebuilds the vertex set. Defaults to following allow_seam_breaking; set false to protect shading and accept coarser levels."),
      lock_border: z.boolean().default(false).describe('Pin open-edge vertices so levels do not pull away from neighbouring meshes.'),
      save: z.boolean().default(true).describe('Save each reduced level as a new version of the asset.'),
      targetFolder: z.string().optional().describe('Also write the chain as <name>_LOD<n>.glb into this absolute folder.')
    }
  }, toolHandler(async ({
    projectId, assetId, ratios,
    allow_seam_breaking: allowSeamBreaking = false,
    simplify_error: simplifyError = 0.05,
    permissive = false,
    aggressive,
    lock_border: lockBorder = false,
    save = true, targetFolder
  }, extra) => {
    const reportProgress = createProgressReporter(extra);
    const { asset, buffer, fileName } = await loadMeshAsset(api, projectId, assetId);
    await reportProgress(10, 100, `Generating ${ratios.length} LOD levels`);

    const form = new FormData();
    form.append('meshFile', meshBlob(buffer), fileName);
    form.append('options', JSON.stringify({
      ratios,
      allow_seam_breaking: allowSeamBreaking,
      simplify_error: simplifyError,
      permissive,
      // Left out when unset so the backend keeps following the seam permission,
      // which is what callers written against the old schema expect.
      ...(aggressive == null ? {} : { aggressive }),
      lock_border: lockBorder
    }));
    const done = await api.apiForm('POST', '/meshes/lods', form);

    const base = baseNameOf(asset);
    // A passthrough level carries no mesh: the backend skips gltfpack for ratio 1
    // and returns null rather than echoing bytes the caller already uploaded.
    const levels = (done.lods || []).map(lod => ({
      ...lod,
      buffer: lod.mesh_b64 ? Buffer.from(lod.mesh_b64, 'base64') : buffer,
      fileName: `${base}_LOD${lod.level}.glb`
    }));

    await reportProgress(80, 100, 'Saving levels');

    const savedAssets = [];
    if (save) {
      for (const level of levels) {
        if (level.passthrough) continue; // LOD0 is the asset itself
        const saved = await saveMeshVersion(api, asset, level.buffer, {
          saveMode: 'version',
          name: `${base} LOD${level.level}`
        });
        savedAssets.push(withAssetUrls(api, saved));
      }
      notifyMutation(projectId);
    }

    const written = targetFolder
      ? await writeFilesToFolder(api, targetFolder, levels.map(level => ({ buffer: level.buffer, name: level.fileName })))
      : null;

    await reportProgress(100, 100, 'Done');
    return {
      levels: levels.map(({ level, ratio, triangles, achieved_ratio, seam_limited, seams_broken, passthrough }) => ({
        level, ratio, triangles, achieved_ratio, seam_limited, seams_broken, passthrough
      })),
      savedAssets,
      written
    };
  }));

  server.registerTool('generate_collision', {
    title: 'Generate collision hulls',
    description: 'Generate convex collision hulls for a project mesh asset with the Python mesh-tools service and save them as a SEPARATE mesh asset (a collider is a sibling of the render mesh, not a new version of it). Returns a GLB scene with one node per hull. "convex_hull", "box", and "sphere" are instantaneous single primitives; "decomposition" runs CoACD to approximate a concave shape with several convex parts — the right answer for anything with a cavity, but it costs tens of seconds regardless of triangle count. Engine-specific hull naming (Unreal UCX) happens at export time in the app, not here. Streams progress.',
    inputSchema: {
      ...meshTarget,
      options: z.object(COLLISION_OPTIONS).default({}).describe('Collision parameters. Any subset may be set; unset keys use their default.'),
      save: z.boolean().default(true).describe('Save the hulls as a new project mesh asset named "<name> (collision)".'),
      targetFolder: z.string().optional().describe('Also write the hull GLB into this absolute folder.')
    }
  }, toolHandler(async ({ projectId, assetId, options = {}, save = true, targetFolder }, extra) => {
    const reportProgress = createProgressReporter(extra);
    const { asset, buffer, fileName } = await loadMeshAsset(api, projectId, assetId);
    await reportProgress(5, 100, `Generating collision for ${asset.name || 'mesh'}`);

    const form = new FormData();
    form.append('meshFile', meshBlob(buffer), fileName);
    form.append('options', JSON.stringify(options));
    form.append('format', 'glb');

    const done = await api.apiFormSse('/meshes/collision', form, evt => {
      const frac = Number(evt?.frac);
      reportProgress(
        Number.isFinite(frac) ? Math.round(5 + frac * 85) : 50,
        100,
        evt?.message || evt?.stage || 'Generating collision hulls'
      );
    });

    const hullBuffer = Buffer.from(done.mesh_b64, 'base64');
    const base = baseNameOf(asset);
    const hullFileName = `${base}_collision.glb`;

    await reportProgress(92, 100, 'Saving hulls');

    let savedAsset = null;
    if (save) {
      savedAsset = withAssetUrls(api, await saveNewAsset(api, projectId, hullBuffer, {
        fileName: hullFileName,
        name: `${base} (collision)`,
        type: 'mesh',
        mime: 'model/gltf-binary'
      }));
      notifyMutation(projectId);
    }

    const written = targetFolder
      ? await writeFilesToFolder(api, targetFolder, [{ buffer: hullBuffer, name: hullFileName }])
      : null;

    await reportProgress(100, 100, 'Done');
    return { stats: done.stats || null, savedAsset, written };
  }));

  server.registerTool('export_mesh', {
    title: 'Export mesh file',
    description: 'Copy a project mesh asset\'s file (GLB passthrough) into an absolute folder on this machine. For engine FBX exports (Unity/Unreal) use convert_mesh_fbx instead; for a LOD chain or collision hulls, pass targetFolder to generate_lods / generate_collision.',
    inputSchema: {
      projectId: z.number().int(),
      assetId: z.number().int(),
      folder: z.string().min(1).describe('Absolute output folder'),
      fileName: z.string().optional().describe('Output file name (defaults to the asset\'s stored file name)')
    }
  }, toolHandler(async ({ projectId, assetId, folder, fileName }) => {
    const { buffer, fileName: storedName } = await loadMeshAsset(api, projectId, assetId);
    return writeFilesToFolder(api, folder, [{ buffer, name: fileName || storedName }]);
  }));

  // ---- parts: read and edit a mesh made of several pieces ------------------------------

  const partsReading = {
    by: z.enum(['auto', 'node', 'island']).optional().describe('What a part is: "node" = the file\'s named objects, "island" = connected pieces of the surface; '
      + '"auto" (default) = nodes when the file has several, else islands. Use the SAME value in every call that addresses parts by number.'),
    minPart: z.number().min(0).max(0.2).optional().describe('Islands smaller than this share of the surface are specks that follow the part they touch (default 0.002).')
  };
  const readingOf = ({ by, minPart }) => ({ ...(by ? { by } : {}), ...(minPart !== undefined ? { minPart } : {}) });

  server.registerTool('describe_mesh', {
    title: 'See a mesh as its parts',
    description: 'READ a mesh made of several pieces before rigging, animating or editing it: every part (a named object of the file, or a connected island of '
      + 'the surface) in its own colour with its NUMBER on it, from 4 views, plus a table - name, material, triangles, share of the surface, centre and size '
      + '(model units, Y up), which parts it touches, how much of it is visible from outside (~0 = hidden inside another part: teeth, eyes, a body under '
      + 'armour), floating (touches nothing), base (a flat stand or ground plate under the model), and on a rigged mesh the bones that move it. '
      + 'Hints name the usual problems: a stand that would be rigged as a limb, floating debris, props split across several bones. '
      + 'Part numbers are what edit_mesh_parts, build_rig (parts), rebind_weights (mode "parts") and rig_rigid_parts (method "parts") take. Read-only.',
    inputSchema: {
      ...meshTarget,
      ...partsReading,
      highlight: z.array(z.number().int()).optional().describe('Only colour and number these parts (the rest grey) - to check a few parts on a busy mesh.')
    },
    annotations: { readOnlyHint: true }
  }, async (args, extra) => {
    try {
      const { projectId, assetId, highlight } = args;
      const reportProgress = createProgressReporter(extra);
      const { asset, buffer } = await loadMeshAsset(api, projectId, assetId);
      await reportProgress(20, 100, 'Reading the parts');
      const profile = await readRigProfile(api, asset.id);
      const d = await runShapeRigTask('describe', { buffer, reading: readingOf(args), profile, highlight });
      return imageAndJson(d.png, {
        assetId: asset.id,
        assetName: asset.name,
        by: d.by,
        triangles: d.triangles,
        size: d.size,
        parts: d.parts,
        ...(d.specks ? { specks: d.specks } : {}),
        hints: d.hints,
        next: d.parts.length > 1
          ? 'Fix the mesh with edit_mesh_parts (delete a stand or debris, move a part into place, separate a prop), or pass these part numbers to build_rig / rebind_weights parts {"<id>": "<bone or chain>"} to make props follow one bone.'
          : 'One part: analyze_shape shows its limbs, build_rig rigs it.'
      });
    } catch (err) {
      return errorResult(err);
    }
  });

  const vec3 = z.tuple([z.number(), z.number(), z.number()]);
  server.registerTool('edit_mesh_parts', {
    title: 'Edit a mesh by its parts',
    description: 'Change a mesh part by part, in ONE call, and save a new version (materials, UVs, textures, skin weights and clips are kept): '
      + 'delete parts (a stand, a ground plate, a stray piece), keep only some, remove debris specks, move / rotate / scale / mirror parts (world space, '
      + 'model units, degrees; about each part\'s centre by default), give parts a node and a name of their own (separate), rename nodes. Operations apply '
      + 'in that order. Part numbers come from describe_mesh with the same by/minPart. Returns the parts AFTER the edit with their image - they are '
      + 'RENUMBERED (by area; separating can also switch an "auto" reading from islands to nodes), so read the new numbers before the next call. '
      + 'On a rigged mesh, moved vertices keep their weights (they move in the rest pose); re-run rebind_weights if a moved part should follow other bones.',
    inputSchema: {
      ...meshTarget,
      ...partsReading,
      delete: z.array(z.number().int()).optional().describe('Parts to remove (their specks go with them).'),
      keep: z.array(z.number().int()).optional().describe('Keep ONLY these parts; everything else is removed.'),
      deleteSpecks: z.enum(['floating', 'all']).optional().describe('Remove debris: "floating" = specks touching nothing, "all" = every speck (island reading).'),
      transform: z.array(z.object({
        parts: z.array(z.number().int()).min(1),
        translate: vec3.optional().describe('Move by [x, y, z] (model units, Y up).'),
        rotate: vec3.optional().describe('Rotate by [x, y, z] degrees (XYZ order) about the pivot.'),
        scale: z.union([z.number().positive(), vec3]).optional().describe('Uniform factor or [x, y, z].'),
        mirror: z.enum(['x', 'y', 'z']).optional().describe('Mirror across the pivot on this axis.'),
        pivot: z.union([z.enum(['centre', 'base']), vec3]).optional().describe('"centre" (default) of the parts\' box, "base" = bottom centre, or a point.')
      })).optional().describe('Moves, applied in order (one part may appear in several).'),
      separate: z.array(z.object({
        parts: z.array(z.number().int()).min(1),
        name: z.string().min(1)
      })).optional().describe('Give these parts a node of their own, with this name (a prop to export or bind on its own).'),
      rename: z.record(z.string(), z.string()).optional().describe('Node reading only: { "<partId>": "<new node name>" }.'),
      ...saveFields
    }
  }, async (args, extra) => {
    try {
      const { projectId, assetId, saveMode = 'version', name } = args;
      const ops = {};
      for (const key of ['delete', 'keep', 'deleteSpecks', 'transform', 'separate', 'rename']) if (args[key] !== undefined) ops[key] = args[key];
      if (!Object.keys(ops).length) throw new Error('Nothing to do: give at least one of delete, keep, deleteSpecks, transform, separate, rename.');
      const reportProgress = createProgressReporter(extra);
      const { asset, buffer } = await loadMeshAsset(api, projectId, assetId);
      if (!/\.glb$/i.test(String(asset.filename || asset.filePath))) throw new Error('edit_mesh_parts edits GLB meshes.');
      await reportProgress(20, 100, 'Editing the parts');
      const profile = await readRigProfile(api, asset.id);
      const result = await runShapeRigTask('edit', { buffer, reading: readingOf(args), ops, profile });
      await reportProgress(80, 100, 'Saving');
      const saved = await saveMeshVersion(api, asset, result.buffer, { saveMode, name: name || `${asset.name || 'Mesh'} (parts edited)` });
      const savedId = saved?.asset?.id ?? saved?.id ?? asset.id;
      notifyMutation(projectId);
      const after = result.after;
      return imageAndJson(after.png, {
        sourceAssetId: asset.id,
        assetId: savedId,
        ...(savedId !== asset.id ? { version: { assetId: savedId, sourceAssetId: asset.id } } : {}),
        done: result.report,
        after: { by: after.by, triangles: after.triangles, size: after.size, parts: after.parts, ...(after.specks ? { specks: after.specks } : {}) },
        hints: after.hints,
        next: `Parts are renumbered: use the numbers above with asset ${savedId}.`
      });
    } catch (err) {
      return errorResult(err);
    }
  });
}
