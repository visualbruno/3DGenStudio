// The modeling reference the AI reads (modeling_guide), GENERATED from the op
// table in ops.js - fields, defaults and kinds cannot drift from what the
// compiler accepts.
import { FAMILIES, LOOK_FIELDS, OPS, PLACE_FIELDS, TYPES } from './ops.js';

const SHARED = new Set([...Object.keys(PLACE_FIELDS), ...Object.keys(LOOK_FIELDS)]);

const CONVENTIONS = `CONVENTIONS
- Units: metres. Y is up, the object faces +Z (its front), its left side is +X. Angles are DEGREES. The ground is y = 0 - stand objects on it.
- A model is a list of ops. Each op is {"id": "<unique name>", "op": "<word>", ...fields}. Ops refer to other ops by id; order does not matter.
- Any number may be an expression using params: "$WIDTH / 2 - 0.01" (+ - * / ^, min max abs sqrt sin cos tan in degrees). Name the key sizes in params so the model stays easy to edit.
- Kinds: a profile is 2-D (u, v); a path is a 3-D polyline; a shape is 3-D. Booleans (union / cut / intersect / trim) need closed solids - every primitive and solid-making op gives one; plane and open meshes are surfaces.
- PARTS: every shape no other op uses becomes a part of the model, named after its op id (or "name"), coloured by "color". Use separate parts for separately coloured or separately moving pieces (wheels, doors, a lid). "output": false hides a helper; true keeps a used shape visible too.
- Every shape op also takes: at (a point, or a LIST of points = one copy at each), rotate [x, y, z] degrees, scale (number or [x, y, z]); applied scale, then rotate, then at. And: name, color ("#rrggbb"), roughness, metallic, output.
- Profiles take at [u, v], rotate (degrees), scale. extrude's view picks the plane: "front" = (u, v) are (x, y) as seen from the front, "left" = as seen from the object's left (u is -z), "top" = from above with the front at the bottom (u is x, v is -z).`;

const WORKFLOW = `HOW TO WORK
1. Look at the references (view_references). Decide the overall size and write the key sizes as params.
2. Block out the big masses first with a few ops, then compare_to_reference. Fix proportions before adding detail. Its reference and model tiles carry a grid of WORLD coordinates: read positions off it (where a shoulder, an eye, a belt is) instead of guessing.
3. Trace silhouettes: polygon (symmetric: true for symmetric objects - give the right half, u >= 0, top to bottom) then extrude with view "front" or "left". Intersect a front extrusion with a side extrusion for a shape that matches both views.
4. Round things: lathe a profile (bottles, vases, wheels), tube along a path (pipes, handles, legs), capsule between two points (limbs), loft through cross-sections (torsos, bottles, boots), smooth a block (soft forms). Creatures, characters and cloth: see ORGANIC below - blend the body, never a pile of separate primitives.
5. Detail last: cut holes and slots, mirror x for symmetric details, array / polar for repeats, box radius or round_corners for soft edges. For a detail pass, zoom: compare_to_reference and view_model take focus (op ids), so a face, a hand or a buckle fills the picture.
6. Read every op report: errors name the field; warnings say when a cut removed nothing or a part floats. Fix them before going on.
7. Save (save_model) when the model is a real improvement worth keeping - not after every small step.`;

const ORGANIC = `ORGANIC RECIPE (creatures, characters, cloth)
- BODY = one blend. Torso: a loft of 4-6 oval sections (hips, waist, chest, shoulders, neck base; square 0.2-0.4 for a broad chest). Limbs: tubes through the joints (shoulder, elbow, wrist / hip, knee, ankle) with a radius per joint. Head: a scaled sphere; muzzle, jaw, cheeks: capsules or spheres. Blend them all with radius ~ half the thinner joined radius; carve eye sockets and the mouth with small spheres (carve_radius ~0.01).
- Model one side (+X) of a symmetric body and mirror x the limbs before blending.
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

const EXAMPLE = `EXAMPLE (a stool)
{"params": {"H": 0.45, "R": 0.17},
 "ops": [
  {"id": "seat", "op": "cylinder", "radius": "$R", "height": 0.04, "at": [0, "$H - 0.02", 0], "color": "#9a6b3f"},
  {"id": "leg", "op": "capsule", "radius": 0.016, "from": [0.12, 0.02, 0], "to": [0.1, "$H - 0.04", 0]},
  {"id": "legs", "op": "polar", "of": "leg", "count": 3, "color": "#6b4a2b"},
  {"id": "ring", "op": "torus", "radius": 0.105, "tube": 0.008, "at": [0, 0.16, 0], "color": "#6b4a2b"}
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

/** The guide text, whole or for one family / section. */
export function modelingGuide(topic = 'all') {
  const sections = [];
  const wanted = String(topic || 'all').toLowerCase();
  if (wanted === 'all' || wanted === 'conventions') sections.push(CONVENTIONS);
  for (const family of FAMILIES) {
    if (wanted !== 'all' && wanted !== family.id) continue;
    const ops = Object.values(OPS).filter(o => o.family === family.id);
    sections.push(`${family.title.toUpperCase()} - ${family.blurb}\n${ops.map(opDoc).join('\n')}`);
  }
  if (wanted === 'all' || wanted === 'organic') sections.push(ORGANIC);
  if (wanted === 'all' || wanted === 'character') sections.push(CHARACTER);
  if (wanted === 'all' || wanted === 'workflow') sections.push(WORKFLOW);
  if (wanted === 'all' || wanted === 'example') sections.push(EXAMPLE);
  if (!sections.length) return `Unknown topic "${topic}". Topics: all, conventions, ${FAMILIES.map(f => f.id).join(', ')}, workflow, example.`;
  return sections.join('\n\n');
}

/** One line per op, for a tool description. */
export function vocabularyLine() {
  return FAMILIES.map(f => `${f.title}: ${Object.values(OPS).filter(o => o.family === f.id).map(o => o.name).join(', ')}`).join('. ');
}
