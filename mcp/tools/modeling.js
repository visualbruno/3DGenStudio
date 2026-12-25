// "Model with AI" tools (group `modeling`): build a mesh from reference images
// by editing a model document - a list of vocabulary ops (modeling/ops.js) -
// and LOOKING at the result after every change.
//
// The model is a DRAFT on the backend (modeling/drafts.js) until save_model:
// edits never create assets, so an AI can iterate freely and the user's
// history only gets the versions the AI chose to keep. Compiling, rendering
// and comparing run here in the tool process (pure JS + WASM).
import { z } from 'zod';
import { Buffer } from 'node:buffer';
import { findProjectAsset } from '../client.js';
import { encodePng, downscaleRgba } from '../../vfx/png.js';
import {
  applyEdits, beautySetup, CAMERA_NAMES, compareWithReferences, compileModel, decodeImage, focusBox, modelChecks, modelingGuide, MODEL_FORMAT,
  readModelDoc, REFERENCE_VIEWS, renderModel, renderShots, setScriptRunner, SKY_NAMES, summarizeCompile, vocabularyLine, writeModelGlb
} from '../../modeling/index.js';
import { imageSilhouette } from '../../modeling/reference.js';

export const MODEL_SOURCE = 'MODELING WITH AI';
const RENDER_VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom', 'three_quarter', 'three_quarter_back'];
const DRAFTS = '/meshes/modeling/drafts';
const SCRIPT_HEADERS = { 'X-GenStudio-Script': '1' };

const text = value => ({ type: 'text', text: JSON.stringify(value ?? null, null, 2) });
const image = png => ({ type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' });

/** A tool body returning { json, images } -> an MCP result with JSON first, then the images. */
function richHandler(fn) {
  return async (args, extra) => {
    try {
      const { json, images = [] } = await fn(args ?? {}, extra);
      return { content: [text(json), ...images.filter(Boolean).map(image)] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] };
    }
  };
}

// Decoded references, per file: comparisons run after every few edits.
const referenceCache = new Map();
async function loadReference(api, projectId, ref) {
  const asset = await findProjectAsset(api, projectId, ref.assetId);
  const file = asset.filename || asset.filePath;
  const key = `${ref.assetId}:${file}`;
  if (!referenceCache.has(key)) {
    const buffer = await api.fetchAssetBuffer(file);
    const decoded = decodeImage(buffer);
    referenceCache.set(key, { buffer, decoded, name: asset.name, file });
    if (referenceCache.size > 12) referenceCache.delete(referenceCache.keys().next().value);
  }
  return { ...ref, ...referenceCache.get(key) };
}

export function registerModelingTools(server, { api, notifyMutation }) {
  // The script op runs Blender through the backend, which checks the user's
  // setting, the caller and the approval, and caches (modeling/scriptRoute.js).
  setScriptRunner(({ code, params, paramNames, inputs }) => api.apiJsonSse('/meshes/script', { code, params, param_names: paramNames, inputs }, null, { headers: SCRIPT_HEADERS }));
  const getDraft = async (draftId) => {
    if (!draftId) throw new Error('draftId is required (from new_model or open_model).');
    return api.apiJson('GET', `${DRAFTS}/${encodeURIComponent(draftId)}`);
  };
  const draftRef = d => ({ draftId: d.id, revision: d.revision, projectId: d.projectId, assetId: d.assetId ?? null });

  /** Compile a document and store it (+ GLB) as the draft's next revision. */
  async function storeRevision(draft, doc, { baseRevision = draft.revision, extra = {} } = {}) {
    const compiled = await compileModel(doc);
    // The draft's file (the Workspace viewer shows it): 512 px textures, light
    // and quick while the AI edits; save_model writes the full size.
    const glb = await writeModelGlb(compiled, { maxTextureSize: 512 });
    const summary = summarizeCompile(compiled);
    const form = new FormData();
    form.append('doc', JSON.stringify(compiled.doc));
    form.append('summary', JSON.stringify({ parts: summary.parts.length, triangles: summary.triangles, size: summary.size, failed: compiled.failed }));
    form.append('model', new Blob([glb], { type: 'model/gltf-binary' }), 'model.glb');
    if (baseRevision !== null) form.append('baseRevision', String(baseRevision));
    for (const [k, v] of Object.entries(extra)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    const meta = await api.apiForm('PUT', `${DRAFTS}/${draft.id}`, form);
    return { compiled, summary, meta };
  }

  const renderArgs = {
    views: z.array(z.enum(RENDER_VIEWS)).min(1).max(6).optional()
      .describe('Views to render (default front, left, top, three_quarter). left = seen from the OBJECT\'s left side; top = from above, front at the bottom.'),
    mode: z.enum(['color', 'parts']).optional().describe('color = the parts\' own colours (default); parts = a distinct colour per part with its name printed on it.')
  };

  server.registerTool('modeling_guide', {
    title: 'Modeling guide',
    description: 'The modeling vocabulary and conventions. With no topic: units and axes, how parts work, the index of topics with their ops, the workflow and an example - read it first. Then read the topics your model needs before using their ops (each gives every op\'s fields and defaults, plus its recipe).',
    inputSchema: {
      topic: z.string().optional().describe('none = the overview; or one or more, comma-separated: conventions, profiles, paths, solids, primitives, combine, deform, detail, organic, character, script, check, look, material, workflow, example (e.g. "organic,character,material")')
    },
    annotations: { readOnlyHint: true }
  }, async ({ topic } = {}) => ({ content: [{ type: 'text', text: modelingGuide(topic || '') }] }));

  server.registerTool('new_model', {
    title: 'New model',
    description: 'Start a new model draft from reference images in a project, each labelled with the side it shows: front (required, the object\'s face), back, left (the OBJECT\'s left side), right, top. Returns draftId for every other modeling tool. The draft is not an asset until save_model.',
    inputSchema: {
      projectId: z.number().int(),
      name: z.string().max(120).optional().describe('What the object is, e.g. "Office chair"'),
      references: z.array(z.object({
        assetId: z.number().int().describe('Image asset id'),
        view: z.enum(REFERENCE_VIEWS)
      })).max(5).optional().describe('The reference images. Leave out to model from a description alone.')
    }
  }, richHandler(async ({ projectId, name, references = [] }) => {
    for (const ref of references) {
      const asset = await findProjectAsset(api, projectId, ref.assetId);
      if (String(asset.type || asset.assetTypeName || '').toLowerCase() !== 'image') throw new Error(`Asset ${ref.assetId} is not an image.`);
    }
    const draft = await api.apiJson('POST', DRAFTS, { body: { projectId, name: name || 'Model', references } });
    return {
      json: {
        draft: draftRef(draft),
        references: draft.references,
        next: draft.references.length ? 'view_references, then modeling_guide (overview, then your topics), then model_ops' : 'modeling_guide (overview, then your topics), then model_ops'
      }
    };
  }));

  server.registerTool('open_model', {
    title: 'Open a saved model',
    description: `Turn a mesh asset saved by save_model back into an editable draft (the model document travels inside the file). Later saves become new versions of it. Only works on assets made with these tools (metadata source "${MODEL_SOURCE}").`,
    inputSchema: {
      projectId: z.number().int(),
      assetId: z.number().int().describe('The saved model asset')
    }
  }, richHandler(async ({ projectId, assetId }) => {
    const asset = await findProjectAsset(api, projectId, assetId);
    const doc = readModelDoc(await api.fetchAssetBuffer(asset.filename || asset.filePath));
    if (!doc) throw new Error(`Asset ${assetId} ("${asset.name}") has no model document inside - it was not made with the modeling tools, so it cannot be edited as ops. Start a new_model and use it as a reference image instead.`);
    const created = await api.apiJson('POST', DRAFTS, { body: { projectId, doc, assetId } });
    // Same content as the saved asset: the draft starts out "saved".
    const { summary, meta } = await storeRevision(created, doc, { extra: { saved: '1' } });
    const view = renderModel(await compileModel(doc), {});
    return { json: { draft: draftRef(meta), ...summary, params: doc.params, notes: doc.notes || undefined }, images: [view?.png] };
  }));

  server.registerTool('view_references', {
    title: 'View reference images',
    description: 'SEE the draft\'s reference images, each labelled with its view, plus the object\'s silhouette proportions in each (height / width of its outline). Look at them before modeling, and again whenever unsure about a detail.',
    inputSchema: {
      draftId: z.string(),
      maxSize: z.number().int().min(128).max(1536).optional().describe('Longest edge in pixels (default 768)')
    },
    annotations: { readOnlyHint: true }
  }, async ({ draftId, maxSize = 768 }) => {
    try {
      const draft = await getDraft(draftId);
      if (!draft.references.length) return { content: [text({ references: [], note: 'This draft has no reference images: model from the user\'s description.' })] };
      const content = [];
      const info = [];
      for (const ref of draft.references) {
        const r = await loadReference(api, draft.projectId, ref);
        const entry = { view: ref.view, assetId: ref.assetId, name: r.name };
        if (r.decoded) {
          const small = downscaleRgba(r.decoded, maxSize);
          const sil = imageSilhouette(downscaleRgba(r.decoded, 512));
          if (sil.bbox) {
            const w = sil.bbox.maxX - sil.bbox.minX + 1, h = sil.bbox.maxY - sil.bbox.minY + 1;
            entry.silhouette = { heightOverWidth: Math.round((h / w) * 100) / 100, found: sil.method === 'alpha' ? 'image cut-out' : 'plain background removed' };
          }
          content.push({ type: 'text', text: `${ref.view.toUpperCase()} view (asset ${ref.assetId}):` });
          content.push(image(encodePng(small.width, small.rgba, small.height)));
        } else {
          entry.note = 'not PNG/JPEG: shown as is, no silhouette numbers';
          content.push({ type: 'text', text: `${ref.view.toUpperCase()} view (asset ${ref.assetId}):` });
          content.push({ type: 'image', data: r.buffer.toString('base64'), mimeType: /\.webp$/i.test(r.file) ? 'image/webp' : 'image/png' });
        }
        info.push(entry);
      }
      return { content: [text({ draft: draftRef(draft), references: info }), ...content] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] };
    }
  });

  server.registerTool('model_ops', {
    title: 'Edit the model',
    description: `Add, replace or remove ops in the model draft, then rebuild it and SEE the result. An op with an existing id REPLACES it; new ids are added. Send many ops in one call. Returns a report (invalid ops are refused with the reason; failed ops name the problem), the parts with their sizes, and renders. Vocabulary - ${vocabularyLine()}. Fields: modeling_guide.`,
    inputSchema: {
      draftId: z.string(),
      ops: z.array(z.record(z.string(), z.any())).max(200).optional()
        .describe('Ops like {"id": "seat", "op": "box", "size": [0.45, 0.04, 0.45], "at": [0, 0.45, 0], "color": "#8b5a2b"}'),
      remove: z.array(z.string()).optional().describe('Op ids to delete'),
      params: z.record(z.string(), z.number().nullable()).optional().describe('Named sizes, used in fields as "$NAME"; null deletes one'),
      notes: z.string().max(4000).optional().describe('Your plan and reminders, kept with the model (replaces the previous notes)'),
      name: z.string().max(120).optional(),
      clear: z.boolean().optional().describe('Remove every op first (start over; params and notes stay)'),
      render: z.boolean().optional().describe('Render views after the edit (default true)'),
      ...renderArgs
    }
  }, richHandler(async ({ draftId, ops, remove, params, notes, name, clear, render = true, views, mode }) => {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const draft = await getDraft(draftId);
      const base = clear ? { ...draft.doc, ops: [] } : draft.doc;
      const { doc, accepted, removed, rejected } = applyEdits(base, { ops, remove, params, notes, name });
      // Scripts whose code the AI sends here are its own: approve them before
      // they run. A script that came inside a model from elsewhere is not
      // approved by editing its other fields.
      const written = (ops || []).filter(o => typeof o?.code === 'string' && accepted.includes(o.id)
        && doc.ops.some(d => d.id === o.id && d.op === 'script' && d.code === o.code)).map(o => o.code);
      if (written.length) await api.apiJson('POST', '/meshes/script/approve', { body: { codes: written }, headers: SCRIPT_HEADERS });
      try {
        const { compiled, summary, meta } = await storeRevision(draft, doc);
        const view = render ? renderModel(compiled, { views, mode }) : null;
        return {
          json: {
            draft: draftRef(meta),
            accepted: accepted.length,
            ...(removed.length ? { removed } : {}),
            ...(rejected.length ? { rejected } : {}),
            ...summary,
            ms: compiled.ms
          },
          images: [view?.png]
        };
      } catch (err) {
        lastError = err;
        if (!/changed \(revision/.test(String(err?.message))) throw err;
      }
    }
    throw lastError;
  }));

  server.registerTool('view_model', {
    title: 'View the model',
    description: 'SEE the model draft from chosen views. focus zooms onto some ops (a face, a hand) so small details fill the tiles; grid prints world coordinates on the straight views (the numbers sculpt strokes take); highlight dims every other part; show also draws helper ops (shapes used by other ops, e.g. the tool of a cut) in magenta - use it to debug a cut that removed nothing.',
    inputSchema: {
      draftId: z.string(),
      ...renderArgs,
      focus: z.array(z.string()).optional().describe('Op ids or part names to zoom onto (any built shape, also ones melted into a blend)'),
      grid: z.boolean().optional().describe('Draw world-coordinate grid lines with labels'),
      highlight: z.array(z.string()).optional().describe('Part ids to emphasise'),
      show: z.array(z.string()).optional().describe('Helper op ids to draw too (flat shading only)'),
      shading: z.enum(['flat', 'lit']).optional().describe('flat (default) reads shapes; lit shows the model in its light - sun, shadows, shine (render_shot for perspective cameras)'),
      size: z.number().int().min(160).max(640).optional().describe('Tile size in pixels (default 320)')
    },
    annotations: { readOnlyHint: true }
  }, richHandler(async ({ draftId, views, mode, focus, grid, highlight, show, shading, size }) => {
    const draft = await getDraft(draftId);
    const compiled = await compileModel(draft.doc, { show: show || [] });
    const view = renderModel(compiled, { views, mode, highlight, extras: compiled.extras, size, focus: focusBox(compiled, focus), grid: Boolean(grid), shading });
    return { json: { draft: draftRef(draft), ...summarizeCompile(compiled) }, images: [view?.png] };
  }));

  const cameraSchema = z.union([
    z.enum(CAMERA_NAMES),
    z.object({
      position: z.array(z.number()).length(3).describe('Camera position [x, y, z] in metres'),
      target: z.array(z.number()).length(3).optional().describe('The point it looks at (default: the centre of the model or the focus)'),
      fov: z.number().min(10).max(100).optional().describe('Vertical field of view in degrees (default 35; 20 = telephoto, 60 = wide)')
    })
  ]);

  // render_shot quality "beauty": the same cameras and light, path-traced by
  // Blender (python-server app/tools/beauty_worker.py) through the backend.
  async function beautyShots(draft, compiled, { cameras, focus, mode, look, size, samples }) {
    const setup = beautySetup(compiled, { cameras: cameras || ['three_quarter', 'eye_level'], focus: focusBox(compiled, focus), look });
    if (!setup) return { json: { draft: draftRef(draft), note: 'The model has no parts yet.' } };
    const shotSize = size || 512;
    const glb = await writeModelGlb(compiled, { maxTextureSize: shotSize > 600 ? 1024 : 512 });
    const form = new FormData();
    form.append('meshFile', new Blob([glb], { type: 'model/gltf-binary' }), 'model.glb');
    form.append('options', JSON.stringify({
      cameras: setup.shots.map(s => ({ position: s.position, target: s.target, fov: s.fov })),
      look: setup.look,
      size: shotSize,
      samples: samples || 64,
      clay: mode === 'clay'
    }));
    const started = Date.now();
    let result;
    try {
      result = await api.apiForm('POST', '/meshes/beauty', form);
    } catch (err) {
      throw new Error(`The beauty render failed: ${err?.message || err}. It needs the Mesh Tools (Python) service with Blender - use quality "fast" (the default) if it is not available.`);
    }
    const images = (result?.images_b64 || []).map(b64 => Buffer.from(b64, 'base64'));
    if (!images.length) throw new Error('The beauty render returned no image.');
    return {
      json: { draft: draftRef(draft), quality: 'beauty', look: setup.look.sky, shots: setup.shots, device: result.device, render_seconds: result.seconds, ms: Date.now() - started },
      images
    };
  }

  server.registerTool('render_shot', {
    title: 'Render a lit shot',
    description: `SEE how the model LOOKS: a lit render from a real camera - sun with soft shadows, sky light, ambient occlusion in the creases, shiny and matte parts, the model standing on the ground (y = 0), in the model's look op (default: studio). Use it after the shape matches the references, and after colour, material or lighting changes. Shots: ${CAMERA_NAMES.join(', ')} - or a custom {position, target, fov}. 1-4 cameras per call (default three_quarter + eye_level). mode clay = one matte grey for every part: the forms alone. sky tries another light without editing the model. quality "beauty" path-traces the same shots in Blender (Cycles: bounced light, real glass, glowing parts light their surroundings; seconds on a GPU, a minute on a CPU; needs the Mesh Tools service): for the finished model or when the user asks for a final render - judge your work with the fast default. Returns the images and each camera's position (reuse or adjust it).`,
    inputSchema: {
      draftId: z.string(),
      cameras: z.array(cameraSchema).min(1).max(4).optional().describe('Named shots or custom cameras (default ["three_quarter", "eye_level"])'),
      focus: z.array(z.string()).optional().describe('Op ids or part names to frame instead of the whole model (a face, a buckle)'),
      mode: z.enum(['color', 'clay']).optional().describe('color = the parts\' colours and materials (default); clay = one matte grey, to judge forms'),
      sky: z.enum(SKY_NAMES).optional().describe('Render in another sky preset for this call only (the model\'s look op stays as it is)'),
      size: z.number().int().min(256).max(1024).optional().describe('Pixels per shot (default 512; fast renders stop at 768)'),
      quality: z.enum(['fast', 'beauty']).optional().describe('fast (default) = the instant preview; beauty = path-traced in Blender, slower'),
      samples: z.number().int().min(16).max(1024).optional().describe('beauty only: path-tracing samples (default 64; 256 for a final image)')
    },
    annotations: { readOnlyHint: true }
  }, richHandler(async ({ draftId, cameras, focus, mode, sky, size, quality, samples }) => {
    const draft = await getDraft(draftId);
    const compiled = await compileModel(draft.doc);
    const look = sky ? { ...(compiled.look || {}), sky } : undefined;
    if (quality === 'beauty') return beautyShots(draft, compiled, { cameras, focus, mode, look, size, samples });
    const result = renderShots(compiled, { cameras: cameras || ['three_quarter', 'eye_level'], focus: focusBox(compiled, focus), mode, look, size: Math.min(768, size || 512) });
    if (!result) return { json: { draft: draftRef(draft), note: 'The model has no parts yet.' } };
    return {
      json: { draft: draftRef(draft), look: result.look, shots: result.shots, triangles: compiled.triangles, ms: result.ms },
      images: [result.png]
    };
  }));

  server.registerTool('compare_to_reference', {
    title: 'Compare with the references',
    description: 'Compare the model with each reference image from the same side. Per view, 4 tiles: the reference and the model with a grid of WORLD coordinates (read positions off it: where an eye, a mouth corner, a knuckle is - sculpt strokes and placements take those numbers), the model\'s part outlines drawn over the reference (yellow = silhouette, cyan = edges between parts: do eyes, hands, belt sit where the picture has them?), and the silhouette overlay (green = both, RED = in the reference but missing from the model -> add material there, BLUE = extra in the model -> remove it), with a match score (0..1), proportions and plain-language hints. focus zooms every tile onto some ops (the head, a hand) at full image resolution - use it for every detail pass. The fit is by the whole silhouette, so match the block-out before zooming.',
    inputSchema: {
      draftId: z.string(),
      views: z.array(z.enum(REFERENCE_VIEWS)).optional().describe('Which references (default all)'),
      focus: z.array(z.string()).optional().describe('Op ids or part names to zoom onto (any built shape, also ones melted into a blend)'),
      size: z.number().int().min(192).max(512).optional().describe('Tile size in pixels (default 256; 384 is good with focus)'),
      shading: z.enum(['flat', 'lit']).optional().describe('lit shows the model tile in its light, to compare colours and materials with the picture (the match score is the same)')
    },
    annotations: { readOnlyHint: true }
  }, richHandler(async ({ draftId, views, focus, size, shading }) => {
    const draft = await getDraft(draftId);
    const refs = draft.references.filter(r => !views || views.includes(r.view));
    if (!refs.length) return { json: { draft: draftRef(draft), note: 'No reference images to compare with.' } };
    const loaded = [];
    for (const ref of refs) {
      const r = await loadReference(api, draft.projectId, ref);
      loaded.push({ view: ref.view, assetId: ref.assetId, image: r.decoded });
    }
    const compiled = await compileModel(draft.doc);
    const result = compareWithReferences(compiled, loaded, { focus: focusBox(compiled, focus), size: size || (focus?.length ? 384 : 256), shading });
    return { json: { draft: draftRef(draft), views: result.views }, images: [result.png] };
  }));

  server.registerTool('inspect_model', {
    title: 'Inspect the model',
    description: 'The whole model document (params, notes, every op) with a per-op build report, every part\'s size, bounds, volume, pieces and contacts, and model-level checks (floating parts, below the ground, open surfaces). Use it to re-read the model before larger changes or to find a problem.',
    inputSchema: { draftId: z.string() },
    annotations: { readOnlyHint: true }
  }, richHandler(async ({ draftId }) => {
    const draft = await getDraft(draftId);
    const compiled = await compileModel(draft.doc, { inspect: true });
    return {
      json: {
        draft: draftRef(draft),
        name: draft.doc.name,
        params: draft.doc.params,
        notes: draft.doc.notes || '',
        references: draft.doc.references,
        ops: draft.doc.ops,
        report: compiled.ops,
        parts: compiled.parts.map(p => ({ id: p.id, name: p.name, size: p.size, bounds: p.bounds, triangles: p.triangles, volume: p.volume, pieces: p.pieces, open: p.open || undefined, touches: p.gaps?.map(g => g.id) })),
        size: compiled.size,
        triangles: compiled.triangles,
        checks: modelChecks(compiled)
      }
    };
  }));

  server.registerTool('save_model', {
    title: 'Save the model',
    description: 'Save the draft as a mesh asset the user keeps: the first save creates a new asset, later saves create a new VERSION of it. Save when the model is a real step forward (a finished block-out, a finished model, a fix the user asked for) - not after every edit. The model stays editable as a draft afterwards.',
    inputSchema: {
      draftId: z.string(),
      name: z.string().max(120).optional().describe('Asset name (default: the model name)'),
      texture_size: z.union([z.literal(512), z.literal(1024), z.literal(2048)]).optional().describe('One texture size for every material, in pixels (default: each material\'s resolution, 1024). 2048 only when the user asks for it')
    }
  }, richHandler(async ({ draftId, name, texture_size: textureSize }) => {
    const draft = await getDraft(draftId);
    const compiled = await compileModel(draft.doc);
    if (!compiled.parts.length) throw new Error('The model has no parts yet - nothing to save.');
    const glb = await writeModelGlb(compiled, { textureSize });
    const assetName = (name || draft.doc.name || 'Model').slice(0, 120);
    const modeling = { format: MODEL_FORMAT, ops: draft.doc.ops.length, parts: compiled.parts.length, triangles: compiled.triangles, draftRevision: draft.revision };
    let saved;
    let previous = null;
    if (draft.assetId) {
      previous = draft.assetId;
      const form = new FormData();
      form.append('assetId', String(draft.assetId));
      form.append('filePath', '');
      form.append('name', assetName);
      form.append('saveMode', 'version');
      form.append('source', MODEL_SOURCE);
      form.append('metadataExtra', JSON.stringify({ modeling }));
      form.append('meshFile', new Blob([glb], { type: 'model/gltf-binary' }), 'model.glb');
      saved = await api.apiForm('POST', '/meshes/editor/save', form);
    } else {
      // A Workspace project keeps its assets off the Kanban board.
      let detached = false;
      try {
        const project = await api.apiJson('GET', `/projects/${draft.projectId}`);
        detached = String(project?.preset || '').toLowerCase() === 'workspace';
      } catch { /* default: a normal project asset */ }
      const form = new FormData();
      form.append('file', new Blob([glb], { type: 'model/gltf-binary' }), `${assetName.replace(/[^\w.-]+/g, '_') || 'model'}.glb`);
      form.append('type', 'mesh');
      form.append('name', assetName);
      form.append('projectId', String(draft.projectId));
      form.append('detached', String(detached));
      form.append('metadata', JSON.stringify({ source: MODEL_SOURCE, modeling, references: draft.doc.references }));
      saved = await api.apiForm('POST', '/assets/upload', form);
    }
    const form = new FormData();
    form.append('assetId', String(saved.id));
    form.append('saved', '1');
    const meta = await api.apiForm('PUT', `${DRAFTS}/${draft.id}`, form);
    notifyMutation?.(draft.projectId);
    const front = draft.doc.references.find(r => r.view === 'front') || draft.doc.references[0];
    return {
      json: {
        draft: draftRef(meta),
        name: assetName,
        ...(previous
          ? { version: { assetId: saved.id, sourceAssetId: previous } }
          : { created: { assetId: saved.id, sourceAssetId: front?.assetId ?? null } }),
        parts: compiled.parts.length,
        triangles: compiled.triangles
      }
    };
  }));
}
