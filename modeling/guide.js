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
2. Block out the big masses first with a few ops, then compare_to_reference. Fix proportions before adding detail.
3. Trace silhouettes: polygon (symmetric: true for symmetric objects - give the right half, u >= 0, top to bottom) then extrude with view "front" or "left". Intersect a front extrusion with a side extrusion for a shape that matches both views.
4. Round things: lathe a profile (bottles, vases, wheels), tube along a path (pipes, handles, legs), capsule between two points (limbs), hull a few spheres (organic masses), smooth a block (soft forms).
5. Detail last: cut holes and slots, mirror x for symmetric details, array / polar for repeats, box radius or round_corners for soft edges.
6. Read every op report: errors name the field; warnings say when a cut removed nothing or a part floats. Fix them before going on.
7. Save (save_model) when the model is a real improvement worth keeping - not after every small step.`;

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
  if (wanted === 'all' || wanted === 'workflow') sections.push(WORKFLOW);
  if (wanted === 'all' || wanted === 'example') sections.push(EXAMPLE);
  if (!sections.length) return `Unknown topic "${topic}". Topics: all, conventions, ${FAMILIES.map(f => f.id).join(', ')}, workflow, example.`;
  return sections.join('\n\n');
}

/** One line per op, for a tool description. */
export function vocabularyLine() {
  return FAMILIES.map(f => `${f.title}: ${Object.values(OPS).filter(o => o.family === f.id).map(o => o.name).join(', ')}`).join('. ');
}
