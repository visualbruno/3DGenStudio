// MCP server for 3D Gen Studio.
//
// Exposes the app's headless capabilities (projects, kanban cards, node graph,
// ComfyUI workflows, AI actions, mesh tools, assets) as MCP tools so any MCP
// client — Claude Desktop/Code, ChatGPT, local LLM stacks — can automate the
// app. Tools call the running backend over loopback HTTP (see client.js).
//
// Context cost: a client injects the WHOLE tool catalog into the model's system
// prompt on every request, before it reads the user's message. The full 116-tool
// catalog is ~216 KB of JSON (~60k tokens) plus ~15 KB of instructions. Clients
// that load tool schemas lazily pay almost nothing; the rest pay it per session.
// For those, TOOL_GROUPS below lets a client load only the groups it needs —
// see resolveGroups(). Instructions are assembled to match (buildInstructions),
// so dropping a group drops its guidance too.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createApiClient } from './client.js';
import { registerProjectTools } from './tools/projects.js';
import { registerCardTools } from './tools/cards.js';
import { registerGraphTools } from './tools/graph.js';
import { registerBatchTools } from './tools/batch.js';
import { registerWorkflowTools } from './tools/workflows.js';
import { registerActionTools } from './tools/actions.js';
import { registerMeshToolTools } from './tools/meshTools.js';
import { registerAssetTools } from './tools/assets.js';
import { registerSettingsTools } from './tools/settings.js';
import { registerTreeTools } from './tools/tree.js';
import { registerVfxTools } from './tools/vfx.js';
import { registerBuildingTools } from './tools/building.js';
import { registerAnimationTools } from './tools/animation.js';
import { registerModelingTools } from './tools/modeling.js';
import { mirroringServer } from './agentMirror.js';

function readAppVersion() {
  try {
    const packagePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(fs.readFileSync(packagePath, 'utf8'))?.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const APP_VERSION = readAppVersion();

// Selectable tool groups, with the approximate tools/list cost of each in chars
// (~3.6 chars per token) so a client can budget its context. The cost figures
// are documentation, not logic — refresh them when tools are added or reworded.
const TOOL_GROUPS = {
  projects: { register: registerProjectTools, cost: 4209 },
  cards: { register: registerCardTools, cost: 5960 },
  graph: { register: registerGraphTools, cost: 5274 },
  batch: { register: registerBatchTools, cost: 14213 },
  workflows: { register: registerWorkflowTools, cost: 10172 },
  actions: { register: registerActionTools, cost: 23354 },
  mesh: { register: registerMeshToolTools, cost: 51323 },
  tree: { register: registerTreeTools, cost: 12476 },
  vfx: { register: registerVfxTools, cost: 11746 },
  building: { register: registerBuildingTools, cost: 12508 },
  animation: { register: registerAnimationTools, cost: 49543 },
  modeling: { register: registerModelingTools, cost: 13795 },
  assets: { register: registerAssetTools, cost: 14093 },
  settings: { register: registerSettingsTools, cost: 1808 }
};

const GROUP_NAMES = Object.keys(TOOL_GROUPS);

// Aliases so a client may use the source-file name it sees in the docs.
const GROUP_ALIASES = {
  meshtools: 'mesh', meshtool: 'mesh', project: 'projects', card: 'cards',
  asset: 'assets', workflow: 'workflows', action: 'actions', setting: 'settings',
  trees: 'tree', treegen: 'tree', buildings: 'building', buildinggen: 'building',
  batches: 'batch', batching: 'batch', model: 'modeling', models: 'modeling', modelling: 'modeling'
};

function normalizeGroup(raw) {
  const key = String(raw).trim().toLowerCase();
  return GROUP_ALIASES[key] || (GROUP_NAMES.includes(key) ? key : null);
}

// Turn a group selector into the ordered list of groups to register.
//
// Accepts a comma/space-separated string or an array, in two forms:
//   include — "projects,graph,workflows"  -> exactly those groups
//   exclude — "-mesh,-actions"            -> everything EXCEPT those
// Mixing both applies the includes first, then subtracts the excludes. Empty,
// absent or "all" means every group, so no working client changes behaviour by
// upgrading.
//
// Unknown names are warned about on stderr and skipped rather than thrown: a
// typo in a client config should not take the server down. A selector that
// resolves to nothing falls back to all groups for the same reason.
export function resolveGroups(selector) {
  const terms = (Array.isArray(selector) ? selector : String(selector ?? '').split(/[,\s]+/))
    .map(term => String(term).trim())
    .filter(Boolean);

  if (terms.length === 0 || terms.some(term => term.toLowerCase() === 'all')) return [...GROUP_NAMES];

  const includes = [];
  const excludes = new Set();
  const unknown = [];

  for (const term of terms) {
    const negated = term.startsWith('-') || term.startsWith('!');
    const name = normalizeGroup(negated ? term.slice(1) : term);
    if (!name) { unknown.push(term); continue; }
    if (negated) excludes.add(name); else includes.push(name);
  }

  if (unknown.length > 0) {
    console.error(`[mcp] ignoring unknown tool group(s): ${unknown.join(', ')}. Valid groups: ${GROUP_NAMES.join(', ')}`);
  }

  // With no positive terms the selector means "everything, minus the excludes".
  const base = includes.length > 0 ? includes : GROUP_NAMES;
  const selected = GROUP_NAMES.filter(name => base.includes(name) && !excludes.has(name));

  if (selected.length === 0) {
    console.error('[mcp] tool-group selector matched no groups — loading all groups instead.');
    return [...GROUP_NAMES];
  }
  return selected;
}

// Server instructions, split so each block ships only when the tools it talks
// about are loaded. `groups` lists every group that must be present for the
// block to be worth its bytes.
const INSTRUCTION_BLOCKS = [
  {
    groups: ['projects', 'graph'],
    text: '- New pipeline: create_project (preset "graph") -> create_node / connect_nodes to lay out the pipeline -> run_workflow or generate_image / generate_mesh to produce assets.'
  },
  {
    groups: ['graph'],
    text: '- IMPORTANT (graph projects): always pass nodeId to run_workflow / generate_image / edit_image / generate_mesh so the results are DISPLAYED on that node. Without nodeId the assets are saved but no node shows them. The first result becomes the node\'s image/mesh; extra results become new nodes stacked below it.'
  },
  {
    groups: ['graph'],
    text: '- IMPORTANT ordering: connect_nodes to wire a node\'s input asset(s) BEFORE you run_workflow / edit_image / generate_mesh on it. The run reads the node\'s connected input at execution time — it feeds the workflow/API and decides whether the result is saved as an edit of the connected image / a version of the connected mesh. Running first and connecting afterwards is wrong: the run sees no input, so it uses none and saves a stray new root asset, and the late connection does not re-run or re-parent it. If you got the order wrong, delete the stray result, connect the inputs, then run again.'
  },
  {
    groups: ['batch'],
    text: '- Batch projects: the loop is get_batch -> update_batch -> run_batch. A batch is a GRID, not a graph: `variables` are declared once, each `group` is one ROW of values for them, and `stages` are a linear chain of actions run once per row — a ComfyUI workflow, or a built-in mesh tool ("optimize" to a target face count, "autouv" to unwrap fresh UVs, "autorig", "transferrig" to copy an earlier rig onto an unrigged mesh, "bake" a high poly onto a low poly, "pbr" to derive normal/roughness/metalness/AO maps from the colour texture, "flatten" every material into one lit albedo for mobile) that saves a new version of its input mesh - so 4 groups x 3 stages is 12 generations, each saved as an ordinary result card. A stage parameter takes a MANUAL value, a VARIABLE (the row supplies it) or the output of an EARLIER STAGE in the same row, which is what makes a chain (image -> mesh -> texture) work; an image/mesh parameter cannot be typed in, so it must be bound to a stage or to an image/mesh variable whose groups pick assets by id. Sources read and write as "manual", "variable:<name>" and "stage:<n>" (1-based) - ids never appear. update_batch REPLACES a whole section (variables / groups / stages), so read it first and send the list back; a row keeps the results already in its cells while it keeps its name (or, renamed, its position), a stage while it keeps its position and workflow. To add, edit or remove ONE row, use add_batch_groups / update_batch_group / remove_batch_groups instead - they leave every other row untouched. run_batch CONTINUES by default (a cell that already produced an asset is kept and reused downstream) - "restart" regenerates instead, and the groups/stages filters narrow it to one row, one step or one cell.'
  },
  {
    groups: ['workflows'],
    text: '- run_workflow inputs is a FLAT map of parameter id -> BARE value: {"6.text": "a red robot", "7.noise_seed": 42}. Never wrap a value in an object or an array — {"6.text": {"value": "a red robot"}} is wrong. Parameter ids come from list_workflows and look like "<nodeId>.<inputKey>"; pass them exactly, and only for the parameters you want to change (an omitted parameter keeps its saved default). An unknown id or a wrapped value is rejected with an error listing the workflow\'s real parameter ids.'
  },
  {
    groups: ['workflows'],
    text: '- ComfyUI: list_workflows returns a COMPACT SUMMARY (id, name, parameter counts) — the library is far too large to return in full. Find the one you want, then call list_workflows again with its name (or workflowId) to get the parameters run_workflow needs. Do not ask for detail:"full" across the whole library. import_workflow adds new ones (inspect_workflow first to discover inputs/outputs). run_workflow blocks with progress until the assets are ready. ComfyUI itself must be running (URL in get_settings).'
  },
  {
    groups: ['workflows', 'graph'],
    text: '- ComfyUI image/mesh (file) parameters are filled AUTOMATICALLY from the target node\'s wired inputs (matched by type) — so for a node whose inputs are connected, do NOT pass inputs for file parameters (no need to guess their ids); just connect_nodes then run_workflow with nodeId. Only set a file-parameter input to override a wired input or when nothing is connected. Set inputs only for non-file parameters (string/number/boolean) you want to change.'
  },
  {
    groups: ['workflows'],
    text: '- When you DO pass an image/mesh (file) parameter in inputs (e.g. in a kanban project with no wiring), the value is just the asset\'s numeric id — nothing else. The SAME plain id works for a root asset, an edit, or a version (a background-removed image is an edit → pass that edit\'s own id, found in the children/edits tree from list_assets). Do NOT pass a file path/filename or a {assetId, editId} object; a bare id is correct.'
  },
  {
    groups: ['workflows', 'actions'],
    text: '- Parent linkage is AUTOMATIC — do NOT manage parentAssetId yourself. run_workflow saves its output under the source it was derived from (the image/mesh input matching the output type, wired or passed in inputs): an image output becomes an edit of that image, a mesh output a version of that mesh. edit_image already saves an edit of its imageSource, and run_mesh_tool saves a version of its assetId. So a re-texture (image+mesh in, mesh out) versions the input mesh, and a background-removal (image in, image out) edits the input image, with no parentAssetId needed. Only pass parentAssetId to override the inferred parent.'
  },
  {
    groups: ['mesh'],
    text: '- Mesh processing: every Mesh Editor mode with a service behind it has its own tool, each documenting its full option set — auto_uv_mesh, auto_retopo_mesh, repair_mesh, auto_rig_mesh, optimize_mesh, generate_lods, bake_mesh_maps, generate_collision, move_mesh_pivot, inspect_mesh, convert_mesh_fbx. run_mesh_tool is the untyped fallback for the same operations. Results save as new versions of the mesh asset, except collision hulls and baked maps, which are saved as separate assets.'
  },
  {
    groups: ['mesh'],
    text: '- Finishing a mesh for an engine: inspect_mesh FIRST — it grades triangles, UVs, texel density, materials, scale, manifoldness, and pivot, and each finding names the tool that fixes it. Typical order: repair_mesh (bad topology) -> auto_retopo_mesh or optimize_mesh (triangle budget) -> auto_uv_mesh (missing/overlapping UVs) -> bake_mesh_maps against the ORIGINAL high-poly (put the lost detail back as a normal map) -> move_mesh_pivot -> generate_lods / generate_collision -> convert_mesh_fbx or export_mesh. Re-run inspect_mesh at the end to confirm.'
  },
  {
    groups: ['mesh'],
    text: '- Meshes made of several pieces: describe_mesh numbers every PART - the file\'s named objects, or the connected islands of a generated mesh (specks follow the part they touch) - in an image, with what each touches, whether it floats, hides inside another part or sits flat under the model (a stand), and on a rigged mesh the bones that move it. edit_mesh_parts then deletes, keeps, moves / rotates / scales / mirrors, separates or renames parts in ONE call and returns the parts renumbered. Numbers depend on the reading (by / minPart): pass the same values wherever you use them.'
  },
  {
    groups: ['mesh', 'animation'],
    text: '- Rigging a mesh made of pieces: describe_mesh first. A stand or debris would be rigged as a limb - delete it (edit_mesh_parts). Props, weapons, helmets, eyes and armour should move as ONE piece with one bone: build_rig parts {"<id>": "arm_R" | "head" | "<bone>" | "rigid" | "exclude"} leaves them out of the body reading and binds them, rebind_weights mode "parts" does the binding on a mesh that is already rigged, and rig_rigid_parts method "parts" (with join) rigs a robot by the same numbers.'
  },
  {
    groups: ['mesh'],
    text: '- Simplification caveat: gltfpack (optimize_mesh, generate_lods) will not collapse vertices on a UV seam, so a textured mesh can barely reduce until allow_seam_breaking is on. Always read stats.achieved_ratio and stats.seam_limited instead of assuming the requested ratio was met.'
  },
  {
    groups: ['assets'],
    text: '- Asset tags: free-form labels for finding assets later. list_asset_tags (no assetId) shows the vocabulary in use with counts — read it before inventing a tag; tag_asset adds/removes/replaces the tags of one asset (root asset, image edit or mesh version); find_assets_by_tags searches the whole library across projects (every tag must match unless matchAll=false). Tags are normalized server-side (trimmed, whitespace-collapsed, lower-cased), so "Sci-Fi" and "sci-fi " are the same tag — but "sci-fi" and "sci fi" are not. TAG AT GENERATION TIME: every tool that saves a generated asset takes the same optional `tags` list (generate_image, edit_image, generate_mesh + the typed tencent/tripo/hitem variants, get_mesh_result, edit_mesh, texture_mesh, rig_mesh_api, run_workflow, get_run_status, generate_tree), which applies them the moment the result is saved — a separate tag_asset call is then only needed to change them later. Tagging never fails a generation: if it fails, the result still comes back with a tagWarnings entry. When a long run returns {status:"running"}, NOTHING is saved and nothing is tagged yet — pass the same tags to the get_mesh_result / get_run_status call that finishes it.'
  },
  {
    groups: ['assets'],
    text: '- Seeing results: use view_asset to LOOK at a generated image (returns the actual image; for meshes it returns the thumbnail when available). Use download_asset to save any asset file to a local folder. Assets also carry direct download URLs in every response.'
  },
  {
    groups: ['vfx'],
    text: '- Particle effects: the loop is get_vfx_graph -> patch the document -> compile_vfx_graph to check it -> save_vfx_graph. THE GRAPH IS THE ASSET (a JSON file, not rows): systems hold contexts (Event -> Spawn -> Initialize -> Update -> Output), each holding an ordered stack of blocks. Blocks reference textures and meshes by SLOT KEY (e.g. "tex_spark") resolved through the graph\'s `references` table - NEVER write an asset id into a block property. Effects are library-global, so there is no projectId anywhere. compile_vfx_graph is pure and fast and reports exactly what the editor shows an author (capacity overflow with the arithmetic, a missing Output, a value varying faster than its stage allows) - run it before saving. save_vfx_graph does NOT render a thumbnail, because that needs a GPU: an effect saved this way shows a placeholder card until someone opens and saves it in the editor. export_vfx_bundle produces the Unity/Unreal bundle; importer plugins read its IR, not its graph.'
  },
  {
    groups: ['building'],
    text: '- Procedural buildings: the loop is describe_building_catalog (once, to learn the vocabulary) -> create_building_graph or get_building -> patch the nodes -> compile_building to check it -> save_building. THE GRAPH IS THE ASSET (a ~10-40KB JSON file, not rows): a DAG of nodes, Footprint -> Mass -> Facade -> Roof -> Trim -> Output. ORDER IS NOT COSMETIC and is the main way an agent gets this wrong - a Roof Detail reads the roof UNDER it, a Trim reads it for its eave, and a Facade REPLACES the storeys it claims, so a node wired in the wrong place compiles clean and quietly does nothing; compile_building says so. Nodes reference textures and meshes by SLOT KEY resolved through the `references` table, and EVERY SLOT HOLDS A LIST (tex_wall.0, tex_wall.1) the compiler rolls from the document seed - use set_building_reference, and NEVER write an asset id into a node property. A style pack is a GRAPH RECIPE, not a texture set: apply_building_style replaces the massing too, which is why one vocabulary covers a Roman villa and a Mayan temple. Buildings are library-global, so there is no projectId anywhere. save_building does NOT render a thumbnail, because that needs a GPU.'
  },
  {
    groups: ['animation'],
    text: '- Animating any rigged mesh (robots, monsters, animals - not only humanoids): describe_rig -> (inspect_rig, annotate_rig if a label or the facing is wrong) -> preview_animation -> save_animation. You never write bone rotations: describe_rig labels the skeleton as a BODY (chains such as spine, neck, head, tail, leg_front_L, wing_R) from its geometry, and a SPEC poses those chains with body-relative degrees - forward/up/left/out swing the tip of a chain that way, turn/pitch/roll rotate about the body axes, twist about the bone - relative to rest. "chain" moves a whole limb from its base, "chain.*" spreads the angle over the chain (a curl), "chain[i]" is one bone. Keys are sparse and interpolated per control; loop:true for cycles; root moves the whole body (metres); ik plants or places a chain tip (offset from its rest position, fixed in the world). For CYCLES use layers instead of hand keys: {type:"gait"} walks any number of legs with planted feet (pattern walk/trot/gallop/tripod/wave, stride and crouch chosen to fit the legs), wave slithers a body or wags a tail, oscillate flaps wings, noise adds idle fidget, spring adds follow-through; layers add on top of keys and may be windowed with start/end/fade. REUSE: a spec with base {library:"fox", clip:"Walk"} (list_motion_library) or base {assetId, clip} RETARGETS that clip onto this rig by body chains - across species and bone names - and keys/layers add on top. PREP a rig first when inspect_rig says so: rebind_weights (smooth / rebuild weights, no GPU), rename_bones (semantic or mixamo names), add_bone / split_bone (missing tail tips, one-bone tails). An UNRIGGED robot or mechanical mesh: rig_rigid_parts (one joint per rigid part). ANY other unrigged mesh - or one whose skeleton is wrong (replace:true) - build_rig rigs it in one call from its curve skeleton (no GPU model): check the image it returns, and if a limb is mislabelled, missing, or "head" is printed on the tail, call build_rig again on the same source asset with branches {number: label} (and forward); for robes, capes, fur or debris use analyze_shape first and build_rig with only:true. publish_animation puts a finished clip in the animation library of the app. ALWAYS LOOK: preview_animation with `pose` to learn what a control does on this rig, then with `spec` for the filmstrip and the checks (foot sliding, floor penetration, pops). Saved clips keep their spec: list_animations with a name returns it for the next edit.'
  },
  {
    groups: ['modeling'],
    text: '- Modeling a NEW mesh from reference images ("Model with AI"): new_model (references labelled front / back / left / right / top - the camera of each is known) -> view_references -> modeling_guide (the overview, then the topics the model needs) -> model_ops -> compare_to_reference -> fix -> render_shot (lit, perspective cameras: how it really looks; a look op sets the light) -> save_model. Give every part a MATERIAL ("material": "oak" / "brick" / "brushed_steel"... or a material op id - modeling_guide topic material): the saved GLB is textured from them (colour, roughness/metalness, normal maps, 1024 px; texture_size 2048 on save_model only when asked). Finish man-made parts with a small bevel on box / cylinder / extrude so edges catch the light, and displace rough natural ones (modeling_guide topic detail). You do not write code or vertices one by one: the model is a list of vocabulary ops (box, cylinder, extrude a traced polygon, lathe, tube, sweep, cut, mirror, array, smooth...) that refer to each other by id, recompiled into a mesh after every edit. Every op that no other op uses becomes a PART (its own node, name and colour in the saved GLB). Metres, Y up, the object faces +Z, its left is +X, degrees. Block out the big masses first and match the silhouettes before adding detail (characters: modeling_guide topic character - then one pass per part with compare_to_reference focus, the hand / eye / hair ops and sculpt strokes); read each op report - an error names the field, a warning says when a cut removed nothing. THE DRAFT IS NOT AN ASSET: edits are free, only save_model creates an asset (the first save) or a new version (later saves) - save when the model is a real step forward. open_model turns a saved model back into a draft.'
  },
  {
    groups: ['tree'],
    text: '- Procedural trees: list_tree_presets -> preview_tree_skeleton (fast, no mesh) to settle the shape -> generate_tree to build and save it. The tree IS its spec: a seeded ~2KB document reproduces the mesh exactly, so vary `seed` for variations and patch `overrides` for changes, rather than trying to edit the resulting mesh. Trees are not project-scoped; omit projectId to save to the global library.'
  }
];

const INSTRUCTIONS_HEADER = '3D Gen Studio automation server.\n\nTypical flows:';

const INSTRUCTIONS_FOOTER = 'Note: the interactive Mesh Editor modes that run in the browser — sculpting, interactive vertex/face modeling, displace, painting, projection, and APPLYING baked maps to a material — are not exposed here, and neither are Image Editor pixel edits. Running a bake IS available (bake_mesh_maps); it returns the maps as image assets. Animation retargeting (the Auto Rig > Animations tab) is browser-only too; authoring NEW animations is available through the animation tools. If the app UI is open in a browser, it may need a refresh to show changes made through these tools.';

// Assemble instructions for the loaded groups, naming what was left out so a
// model reports a missing tool group as "not exposed here" rather than
// concluding the app cannot do it at all.
export function buildInstructions(groups) {
  const loaded = new Set(groups);
  const bullets = INSTRUCTION_BLOCKS
    .filter(block => block.groups.every(group => loaded.has(group)))
    .map(block => block.text);

  const omitted = GROUP_NAMES.filter(name => !loaded.has(name));
  // Header and bullets are one block (no blank line between them), then a blank
  // line before each following block.
  const parts = [[INSTRUCTIONS_HEADER, ...bullets].join('\n'), INSTRUCTIONS_FOOTER];
  if (omitted.length > 0) {
    parts.push(`Tool groups not loaded in this session: ${omitted.join(', ')}. Those capabilities exist in the app but are not exposed right now — say so rather than reporting them as impossible.`);
  }
  return parts.filter(Boolean).join('\n\n');
}

// Build a fully-registered MCP server instance.
// baseUrl: origin of the running backend (defaults to loopback :3001).
// notifyMutation(projectId): optional hook fired after any mutation so the
//   host process can push a refresh signal to open browser UIs.
// groups: tool-group selector (see resolveGroups). Defaults to the MCP_TOOLS
//   env var, and to every group when that is unset.
// agentRunId: set when an in-app "Animate with AI" run drives this server
//   (header x-genstudio-agent-run over HTTP, GENSTUDIO_AGENT_RUN over stdio);
//   tools then mirror previews and new versions to that run's live stream.
export function buildMcpServer({ baseUrl, notifyMutation, groups, agentRunId } = {}) {
  const api = createApiClient(baseUrl);
  const selected = resolveGroups(groups ?? process.env.MCP_TOOLS);
  const server = new McpServer(
    { name: '3d-gen-studio', version: APP_VERSION },
    { instructions: buildInstructions(selected) }
  );

  const runId = agentRunId ?? process.env.GENSTUDIO_AGENT_RUN ?? null;
  const ctx = {
    api,
    notifyMutation: typeof notifyMutation === 'function' ? notifyMutation : () => {},
    agentRunId: runId && /^[A-Za-z0-9_-]{6,64}$/.test(runId) ? runId : null
  };

  const target = mirroringServer(server, api, ctx.agentRunId);
  for (const name of selected) TOOL_GROUPS[name].register(target, ctx);

  return server;
}

export { GROUP_NAMES, TOOL_GROUPS };
