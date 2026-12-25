// The modeling reference the AI reads (modeling_guide), GENERATED from the op
// table in ops.js - fields, defaults and kinds cannot drift from what the
// compiler accepts.
import { FAMILIES, LOOK_FIELDS, OPS, PLACE_FIELDS, TYPES } from './ops.js';
import { MATERIALS, MATERIAL_NAMES } from './materials.js';

const SHARED = new Set([...Object.keys(PLACE_FIELDS), ...Object.keys(LOOK_FIELDS)]);

const CONVENTIONS = `CONVENTIONS
- Units: metres. Y is up, the object faces +Z (its front), its left side is +X. Angles are DEGREES. The ground is y = 0 - stand objects on it.
- A model is a list of ops. Each op is {"id": "<unique name>", "op": "<word>", ...fields}. Ops refer to other ops by id; order does not matter.
- Any number may be an expression using params: "$WIDTH / 2 - 0.01" (+ - * / ^, min max abs sqrt sin cos tan in degrees). Name the key sizes in params so the model stays easy to edit.
- Kinds: a profile is 2-D (u, v); a path is a 3-D polyline; a shape is 3-D. Booleans (union / cut / intersect / trim) need closed solids - every primitive and solid-making op gives one; plane and open meshes are surfaces.
- PARTS: every shape no other op uses becomes a part of the model, named after its op id (or "name"), coloured by "color". Use separate parts for separately coloured or separately moving pieces (wheels, doors, a lid). "output": false hides a helper; true keeps a used shape visible too.
- Every shape op also takes: at (a point, or a LIST of points = one copy at each), rotate [x, y, z] degrees, scale (number or [x, y, z]); applied scale, then rotate, then at. And: name, material (a preset such as "oak", "brick", "brushed_steel", or a material op id - see MATERIALS), color ("#rrggbb", tints the material), roughness, metallic, output.
- Profiles take at [u, v], rotate (degrees), scale. extrude's view picks the plane: "front" = (u, v) are (x, y) as seen from the front, "left" = as seen from the object's left (u is -z), "top" = from above with the front at the bottom (u is x, v is -z).`;

const WORKFLOW = `HOW TO WORK
1. Look at the references (view_references). Decide the overall size and write the key sizes as params.
2. Block out the big masses first with a few ops, then compare_to_reference. Fix proportions before adding detail. Its reference and model tiles carry a grid of WORLD coordinates: read positions off it (where a shoulder, an eye, a belt is) instead of guessing.
3. Trace silhouettes: polygon (symmetric: true for symmetric objects - give the right half, u >= 0, top to bottom) then extrude with view "front" or "left". Intersect a front extrusion with a side extrusion for a shape that matches both views.
4. Round things: lathe a profile (bottles, vases, wheels), tube along a path (pipes, handles, legs), capsule between two points (limbs), loft through cross-sections (torsos, bottles, boots), smooth a block (soft forms). Creatures, characters and cloth: see ORGANIC below - blend the body, never a pile of separate primitives.
5. Detail last: cut holes and slots, mirror x for symmetric details, array / polar for repeats, then the surface (DETAIL): bevel the edges of man-made parts, displace rough natural ones. For a detail pass, zoom: compare_to_reference and view_model take focus (op ids), so a face, a hand or a buckle fills the picture.
6. Read every op report: errors name the field; warnings say when a cut removed nothing or a part floats. Fix them before going on.
7. Write down what must stay true with check ops (topic check), once the parts are placed: the legs touch the seat, the model stands on the ground, a door keeps 2 mm from its frame, the overall height is 0.9 m. Every later report re-checks them, so a fix elsewhere cannot quietly break them.
8. Save (save_model) when the model is a real improvement worth keeping - not after every small step.`;

const ORGANIC = `ORGANIC RECIPE (creatures, characters, cloth)
- BODY = one blend. Torso: a loft of 4-6 oval sections (hips, waist, chest, shoulders, neck base; square 0.2-0.4 for a broad chest). Limbs: tubes through the joints (shoulder, elbow, wrist / hip, knee, ankle) with a radius per joint. Head: a scaled sphere; muzzle, jaw, cheeks: capsules or spheres. Blend them all with radius ~ half the thinner joined radius; carve eye sockets and the mouth with small spheres (carve_radius ~0.01).
- Model one side (+X) of a symmetric body and mirror x the limbs before blending.
- With Blender scripts allowed, a SOFT CARTOON body (chibi, mascot, plush, mushroom) can instead be blocked out with low-poly shapes and subdivided in a script op with inputs (topic script): even, rounded curves. Keep the blend for bodies with anatomy (muscles, joints, a face to sculpt).
- On top of the body, as separate parts: eyes (the eye op), hands (the hand op), hair (the hair op), horns and antlers (tubes, or lofts ending at radius 0.001), ears (tube aspect 0.3-0.5 or a thin loft), claws, hooves. See CHARACTER below.
- CLOTH = hollow lofts around the body (hollow 0.004-0.01): skirt or robe (axis "y", sections from the waist down to the hem), sleeves (sections from shoulder to cuff along the arm, widening for a bell sleeve), boots (open "end"), collars. Make each section a little bigger than the body under it so the body never pokes through.
- Tails, ears, fins and wings are flat: tube aspect 0.3-0.6, or a loft with wide thin sections.
- A blend is meshed on a grid (detail ~ longest side / 160, ~1 cm for a person): parts thinner than 2x detail break up. Keep thin things out of the body blend, or blend a small feature (a hand, a face) on its own with a finer detail and feed that blend to the body blend.`;

const CHARACTER = `CHARACTER RECIPE (people, statues, creatures) - work in passes, part by part
A character takes 10-25 model_ops calls. Never stop after the block-out: it is a quarter of the job.
Use straight views: a 3/4 picture in the front slot cannot be matched.
1. BLOCK-OUT: the body blend (ORGANIC above) with the head, torso, limbs and the big cloth masses; compare_to_reference (no focus) until proportions match; save_model.
2. HEAD AND FACE: compare_to_reference focus ["<head op>"]. Read the eye line, nose tip, mouth corners and chin off the grid. Shape the skull and jaw in the head blend; then one sculpt op on the head for the features: carve the mouth line and the lid creases, add the nose bridge, brows, lips and cheekbones, inflate cheeks, carve nostrils with one-point strokes. Typical sizes for a 1.8 m person: stroke radius 0.003-0.008, eye radius 0.012 with centres at x = +-0.032. Eyes: the eye op sunk into the head, mirror x. Ears: tubes or thin lofts.
3. HANDS: the hand op, never a sphere or a capsule. Place its wrist at the forearm end, pose it like the picture (fist, relaxed, open, point, grip, rest), aim it with direction and palm; mirror x for the other side. Check with compare_to_reference focus ["<hand op>"].
4. TORSO AND CLOTH: focus on the torso; loft the garments (hollow), sculpt folds (carve strokes along a fold, add strokes along a ridge), belts as torus or loft, buttons as small spheres.
5. LEGS AND FEET: focus on them; boots as lofts with an open end, toes as a blend.
6. HAIR: the hair op - length front / sides / back, part, fringe, wave (~0.3 x width for wavy hair); avoid the neck and shoulders so long hair rests on them. Leave merge, spread and flip at their defaults unless the picture clearly needs them: raising them melts the locks into lumps. Layer two hair ops for a short top over long back hair; buns and braids are spheres and tubes on top.
7. ACCESSORIES: jewelry, weapons, crowns, straps as separate parts.
After each pass: compare_to_reference with that focus, fix what the outlines tile shows out of place, save_model when it is better.
Sculpt strokes: the coordinates are the two numbers the view's grid shows (front: [x, y]); draw a mouth as 3-5 points from corner to corner, a brow as 3-4 points, a fold along its length. Several strokes go in one sculpt op; sculpt the head, not the whole body (the head's own fine grid keeps details sharp).`;

const LOOK = `LOOK AND LIGHT - after the shape is right
- view_model and compare_to_reference are flat on purpose: they show shapes. To see how the model LOOKS, call render_shot: soft sun shadows, sky light, ambient occlusion in creases, shiny or matte parts, the model standing on the ground, from a camera you choose.
- Cameras: three_quarter (the product shot), eye_level (how a person standing nearby sees it - proportions read true), low_hero (from the ground up: big and imposing), high, front / back / left / right, three_quarter_back - or {"position": [x, y, z], "target": [x, y, z], "fov": 35}. Ask for 2-4 cameras in one call.
- quality "beauty" path-traces the same shots in Blender: light bounces between parts, glass refracts, glowing parts light what is around them, shadows are exact. It takes seconds (a minute without a GPU) and needs the Mesh Tools service: use it for the finished model or when the user asks for a final render (size 768-1024, samples 128-256), and judge your work with the fast default.
- mode "clay" renders every part in one matte grey: it shows the forms alone (dents, lumps, seams between parts, proportions) without the colours distracting.
- The look is saved in the model: the user's 3-D viewer shows the model in it (its sky, sun and ground), so choose one that presents the object well.
- Light it like the reference: a look op picks the sky preset (studio, day, golden_hour, overcast, night) and moves the sun. Low sun from the side (sun_elevation 10-25, sun_azimuth +-60..100) shows surface relief; overcast shows colours evenly.
- Judge each shot: does the silhouette read; do the parts separate (colour, material, a gap or a shadow line); does it stand on the ground (a contact shadow, nothing floating or sinking); does every part look like what it is made of (MATERIALS: a material preset per part - metal shines, wood shows grain, stone is rough), at the right texture scale; is anything faceted that should be round (more segments); do edges catch the light (DETAIL: bevel) or look razor-cut.`;

const MATERIALS_TEXT = `MATERIALS - what each part is made of
- Every part is textured in the saved model (colour, roughness, metalness and relief that tile at a real size), so give every part a material: "material": "oak" on the shape. Without one a part is plain: one flat colour.
- The presets are described under the material op (preset). One texture repeat covers: ${MATERIAL_NAMES.filter(n => MATERIALS[n].pattern !== 'plain').map(n => `${n} ${MATERIALS[n].scale} m`).join(', ')}.
- color on a part tints its material (a dark "#4a2e1a" oak = walnut); roughness / metallic on a part override the material's.
- A material op changes a preset once for several parts: {"id": "hull_paint", "op": "material", "preset": "painted_metal", "color": "#2f4f3a", "wear": 0.4}, then "material": "hull_paint" on each part. scale = metres per repeat (bigger bricks, wider boards, coarser grain); rotate 90 turns grain and boards to run up; wear = chips, rust, stains, grime; bump = relief strength; glowing parts light up (emissive).
- Textures follow the WORLD axes (a box projection: each face takes the side it faces), so a long wall gets a long row of bricks and nothing is stretched. Curved parts change side where their surface turns past 45 degrees; low-contrast materials (plastic, skin, fabric, plaster) hide those seams best on round organic parts.
- render_shot shows the textures, and so do view_model and compare_to_reference with shading "lit" (flat shading shows shapes and plain colours). Check the scale against the model: bricks the size of a hand or boards as wide as a door are wrong - set scale.
- Texture size: 1024 px per material by default; resolution 2048 on a material op, or save_model texture_size 2048, only when the user asks for more detail. Drafts use 512 px.`;

const DETAIL = `DETAIL - edges and surfaces, after the shapes are right
- Real objects have no razor-sharp edges: a thin bevel catches a highlight along every edge, and in a render that is what makes a part look solid and made. Give man-made parts a bevel: box, cylinder, cone and extrude take bevel (metres) and bevel_segments (1 = a flat chamfer for wood, stone, machined metal; 3-4 = rounded for plastic, cast metal, ceramic, worn edges). Sizes: about 1-3% of the part, 0.002-0.01 m on furniture and props, 0.02-0.05 m on a building block. cylinder and cone also take bevel_ends (both, top, bottom); extrude takes bevel_sides (both, front, back).
- A bevel has to fit: a bevel bigger than half the thinnest part (or a short edge of a profile) is an error that says so. Twisted or tapered extrusions cannot be bevelled.
- round_edges rounds the edges of any solid - booleans, cuts, unions - by radius (concave: true also fills the inner corners). It is slow (seconds, up to 6000 input triangles) and removes anything thinner than 2 x radius: bevel the inputs when you can, use round_edges on the final combined part.
- Pick the edges like a modeler would: edges "vertical" rounds only the edges running up (a cabinet's corners, exact), "top" the rims of faces looking up (a tabletop, a lid, the rims of holes cut from the top), "bottom", "horizontal", "sharp" every edge sharper than angle (30 degrees: the facets of a curved side are not edges). within limits the rounding to a helper shape (one worn corner, the front only). Where two picked edges meet, or near the ends of a picked edge, the rounding blends over about 2 x radius.
- displace roughens a surface along its normals: rock (ridges and cracks) for boulders, cliffs, broken stone; noise for lumpy clay, dough, terrain; cells for hammered metal, scales, cobbles; streaks along an axis for bark, wood, fibres. amount = the most it moves in metres, size = the bump size. Keep amount about 5-20% of size (a boulder: size 0.2, amount 0.03; hammered copper: size 0.03, amount 0.001). within + fade limit it to a helper shape (a chipped corner, a worn base).
- displace adds geometry (detail defaults to size / 6): keep it to the parts that need it. smooth subdivides and rounds a whole blocky form; displace is for the texture of its surface.
- Fine relief (wood grain, brick mortar, pores) comes from the MATERIAL's textures, not from geometry: displace is for bumps bigger than a few millimetres that change the silhouette.
- Check with render_shot (low sun from the side shows relief best).`;

const SCRIPT = `SCRIPT - Blender Python for what the other ops cannot make
- Only when the user allowed it (Settings > AI Agent). If a script op fails with "turned off", build it with the other ops and tell the user once that they can allow scripts.
- Use a script for: smooth organic or product forms (a coarse cage + a Subdivision Surface modifier), modifiers (array, array along a curve, screw, solidify, simple deform, bevel), curves with a bevel depth (cables, railings, wrought iron), and procedural repeats (fences, tiles, shelves of books, scattered stones) - one loop instead of dozens of ops. Use the other ops for simple parts and for what you will tune often: a script reruns whole (seconds, up to minutes).
- The scene starts EMPTY. Blender's axes, converted for you: Z is up and the ground is z = 0, the front faces -Y, the left side is +X; metres. Make objects with bpy.ops.mesh.primitive_*_add, bpy.data, bmesh or curves; name each one (obj.name = "rail"): the part is "<op id>_<name>". Apply an object's scale (bpy.ops.object.transform_apply(scale=True)) before modifiers that measure in its space (array offsets, bevel widths).
- Params: P["WIDTH"] is the model's param; the script reruns when a param it mentions changes.
- Subdivide BLOCKY block-outs (boxes, low-segment cylinders and spheres, unions): a blend, a sculpt or any dense mesh is already smooth, and subdividing it only multiplies its triangles.
- inputs sends your own shapes into the scene first: "inputs": ["body", "lid"] puts objects named body and lid there (one welded mesh each, placed, with their material). Block a form out with the other ops, then in the script add a Subdivision Surface (smooth organic forms from a blocky blend or loft), solidify, bevel or a curve deform to it, or edit it with bmesh. Inputs are used up like any op's inputs: what the script leaves visible (inputs included) becomes the parts.
- Each visible mesh object (modifiers applied) becomes a part: closed meshes are solids that booleans take, open ones are surfaces. Join repeats into one object (bpy.ops.object.join, or one bmesh) - at most 64 objects and 5 minutes, and the user's triangle limit (Settings > AI Agent, 300k unless raised) counts the inputs and the result. Objects named "_..." and hidden ones (hide_render) are helpers: cutters for a boolean modifier, curves to follow.
- Materials: name a Blender material after a preset ("oak", "brushed_steel"...) or a material op id for that textured material; any other material gives its Principled Base Color, Roughness and Metallic as a plain one. An object without a material takes the op's material and color. One material per object keeps it one solid; several split it into open parts.
- Normals follow the model's crease rule (edges sharper than 40 degrees stay sharp): shade_smooth is not needed.
- The model_ops report lists each script's objects (triangles, material, open) and its print() output; an error names the line. piece takes one object out as its own shape (to cut with it, mirror or copy it); placement fields on the script op move all of its objects.
- The script models and nothing else: no files, no network, no other programs.
- Example with inputs, a smooth pebble from a box: {"id": "pebble", "op": "script", "inputs": ["block"], "code": "import bpy\\nob = bpy.data.objects['block']\\nob.modifiers.new('smooth', 'SUBSURF').levels = 3"}
- Example, a row of bevelled posts:
  {"id": "fence", "op": "script", "material": "oak", "code": "import bpy\\nbpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, P['H'] / 2))\\npost = bpy.context.active_object\\npost.name = 'posts'\\npost.scale = (0.06, 0.06, P['H'])\\nbpy.ops.object.transform_apply(scale=True)\\nrow = post.modifiers.new('row', 'ARRAY')\\nrow.count = int(P['N'])\\nrow.use_relative_offset = False\\nrow.use_constant_offset = True\\nrow.constant_offset_displace = (P['GAP'], 0, 0)\\nedge = post.modifiers.new('edges', 'BEVEL')\\nedge.width = 0.006\\nedge.segments = 2"}`;

const EXAMPLE = `EXAMPLE (a stool)
{"params": {"H": 0.45, "R": 0.17},
 "ops": [
  {"id": "seat", "op": "cylinder", "radius": "$R", "height": 0.04, "at": [0, "$H - 0.02", 0], "bevel": 0.006, "bevel_segments": 3, "material": "oak"},
  {"id": "leg", "op": "capsule", "radius": 0.016, "from": [0.12, 0.02, 0], "to": [0.1, "$H - 0.04", 0]},
  {"id": "legs", "op": "polar", "of": "leg", "count": 3, "material": "oak", "color": "#6b4a2b"},
  {"id": "ring", "op": "torus", "radius": 0.105, "tube": 0.008, "at": [0, 0.16, 0], "material": "brushed_steel"}
 ]}`;

function fieldDoc(name, f) {
  let type = f.type === 'enum' ? f.values.map(v => `"${v}"`).join('|') : TYPES[f.type].doc;
  if (f.kinds) type = `${f.type === 'refs' ? 'ids of' : 'id of a'} ${f.kinds.join('/')}${f.type === 'refs' ? 's' : ''}`;
  const def = f.required ? 'required' : (f.default === null || f.default === undefined ? 'optional' : `default ${JSON.stringify(f.default)}`);
  return `${name}: ${type}, ${def} - ${f.desc}`;
}

function opDoc(spec) {
  const own = Object.entries(spec.fields).filter(([name]) => !(spec.makes === 'shape' && SHARED.has(name)));
  const lines = [`- ${spec.name} -> ${spec.makes}: ${spec.summary}`];
  for (const [name, f] of own) lines.push(`    ${fieldDoc(name, f)}`);
  return lines.join('\n');
}

// Recipe and advice topics (beside the op families), for the topic index.
const TOPIC_NOTES = {
  conventions: 'units, axes, ids, parts, params, expressions',
  detail: 'bevels, round_edges and displace: edges and surfaces after the shapes are right',
  organic: 'recipe for creatures, characters and cloth (one blend body, lofted clothing)',
  character: 'the pass-by-pass recipe for people, statues and creatures (head, hands, cloth, hair)',
  script: 'Blender Python for what the other ops cannot make (subdivision, modifiers, curves, repeats)',
  look: 'render_shot, cameras, skies and the sun',
  material: 'material presets, texture scale and the material op',
  workflow: 'the recommended order of work',
  example: 'a complete small model'
};
const TOPIC_ALIASES = { materials: 'material', all: '', overview: '' };
// Claude Code keeps a tool result over ~50 KB out of the conversation (saved
// to a file the agent cannot open): every answer stays well under that.
const GUIDE_BUDGET = 30000;

export function guideTopics() {
  return [...new Set(['conventions', ...FAMILIES.map(f => f.id), 'detail', 'organic', 'character', 'script', 'look', 'material', 'workflow', 'example'])];
}

/** The short answer with no topic: conventions, the topic index, the workflow, the example. */
function guideOverview() {
  const index = guideTopics().filter(t => t !== 'conventions').map((t) => {
    const family = FAMILIES.find(f => f.id === t);
    const ops = family ? Object.values(OPS).filter(o => o.family === t).map(o => o.name) : [];
    const what = TOPIC_NOTES[t] ? `${family ? `${family.title}; ` : ''}${TOPIC_NOTES[t]}` : family.title;
    return `- ${t}: ${what}${ops.length ? ` - ops: ${ops.join(', ')}` : ''}`;
  });
  return [
    CONVENTIONS,
    `TOPICS - every op's fields and defaults are in its topic: read the topics this model needs BEFORE using their ops (never guess a field name). Several in one call: modeling_guide topic "primitives,combine,material" (furniture, props), "organic,character,material" (characters), "script" (Blender scripts).\n${index.join('\n')}`,
    WORKFLOW,
    EXAMPLE
  ].join('\n\n');
}

/** The guide: an overview with no topic; one or more topics ("organic,character"); "full" for everything. */
export function modelingGuide(topic = '') {
  const names = String(topic || '').toLowerCase().split(/[\s,]+/).map(t => (t in TOPIC_ALIASES ? TOPIC_ALIASES[t] : t)).filter(Boolean);
  if (!names.length) return guideOverview();
  if (names.includes('full')) return guideSections('all');
  const known = guideTopics();
  const unknown = names.filter(n => !known.includes(n));
  if (unknown.length) return `Unknown topic${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `"${n}"`).join(', ')}. Topics: ${known.join(', ')} (several: "organic,character"; none = the overview).`;
  const out = [];
  const skipped = [];
  let size = 0;
  for (const name of [...new Set(names)]) {
    const text = guideSections(name);
    if (out.length && size + text.length > GUIDE_BUDGET) { skipped.push(name); continue; }
    out.push(text);
    size += text.length + 2;
  }
  if (skipped.length) out.push(`(Not included, to keep this answer short: ${skipped.join(', ')} - ask for ${skipped.length > 1 ? 'them' : 'it'} in another call.)`);
  return out.join('\n\n');
}

function guideSections(topic) {
  const sections = [];
  const wanted = topic;
  if (wanted === 'all' || wanted === 'conventions') sections.push(CONVENTIONS);
  for (const family of FAMILIES) {
    if (wanted !== 'all' && wanted !== family.id && !(family.id === 'material' && wanted === 'materials')) continue;
    const ops = Object.values(OPS).filter(o => o.family === family.id);
    sections.push(`${family.title.toUpperCase()} - ${family.blurb}\n${ops.map(opDoc).join('\n')}`);
  }
  if (wanted === 'all' || wanted === 'organic') sections.push(ORGANIC);
  if (wanted === 'all' || wanted === 'character') sections.push(CHARACTER);
  if (wanted === 'all' || wanted === 'look') sections.push(LOOK);
  if (wanted === 'all' || wanted === 'material' || wanted === 'materials') sections.push(MATERIALS_TEXT);
  if (wanted === 'all' || wanted === 'detail' || wanted === 'deform') sections.push(DETAIL);
  if (wanted === 'all' || wanted === 'script') sections.push(SCRIPT);
  if (wanted === 'all' || wanted === 'workflow') sections.push(WORKFLOW);
  if (wanted === 'all' || wanted === 'example') sections.push(EXAMPLE);
  return sections.join('\n\n');
}

/** One line per op, for a tool description. */
export function vocabularyLine() {
  return FAMILIES.map(f => `${f.title}: ${Object.values(OPS).filter(o => o.family === f.id).map(o => o.name).join(', ')}`).join('. ');
}
