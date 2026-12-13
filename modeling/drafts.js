// Model drafts: the model an AI is building, kept on the backend between tool
// calls - NOT an asset. The AI edits it as often as it likes (each edit bumps
// the revision and the Workspace preview follows); only save_model turns it
// into an asset and a history entry. The user asked for exactly that: "don't
// save an edit each time a vertex / face is added, let the AI decide".
//
// DATA_DIR/modeling-drafts/<id>/draft.json  meta + the model document
//                               model.glb   the latest compiled mesh
//
// Routes live under /api/meshes/ so a server-mode deployment never mounts them
// (serverMode.js: /api/meshes is local-only) - the tools compile in-process on
// the user's machine.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { emptyModel, normalizeModel, normalizeReferences } from './doc.js';

const ID = /^[a-f0-9]{24}$/;
const KEEP_DAYS = 30;
const MAX_GLB = 200 * 1024 * 1024;

function metaOf(draft) {
  return {
    id: draft.id,
    projectId: draft.projectId,
    name: draft.doc?.name || 'Model',
    references: draft.doc?.references || [],
    revision: draft.revision,
    assetId: draft.assetId ?? null,
    savedRevision: draft.savedRevision ?? null,
    summary: draft.summary || null,
    hasModel: Boolean(draft.hasModel),
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt
  };
}

export function createDraftStore(dataDir) {
  const root = path.join(dataDir, 'modeling-drafts');
  const dirOf = id => path.join(root, id);
  // One writer per draft at a time: an AI's rapid edits must not interleave.
  const locks = new Map();
  const locked = (id, fn) => {
    const prev = locks.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(id, next);
    next.finally(() => { if (locks.get(id) === next) locks.delete(id); }).catch(() => {});
    return next;
  };

  async function read(id) {
    if (!ID.test(String(id))) return null;
    try {
      return JSON.parse(await fs.readFile(path.join(dirOf(id), 'draft.json'), 'utf8'));
    } catch {
      return null;
    }
  }
  async function write(draft) {
    await fs.mkdir(dirOf(draft.id), { recursive: true });
    const file = path.join(dirOf(draft.id), 'draft.json');
    await fs.writeFile(`${file}.tmp`, JSON.stringify(draft));
    await fs.rename(`${file}.tmp`, file);
  }

  async function prune() {
    let entries = [];
    try { entries = await fs.readdir(root); } catch { return; }
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    for (const id of entries) {
      if (!ID.test(id)) continue;
      const draft = await read(id);
      if (draft && Date.parse(draft.updatedAt) < cutoff) await fs.rm(dirOf(id), { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    root,
    read,
    async create({ projectId, name, references, doc, assetId }) {
      const id = crypto.randomBytes(12).toString('hex');
      const now = new Date().toISOString();
      const model = doc ? normalizeModel({ ...doc, ...(name ? { name } : {}), ...(references ? { references } : {}) }) : emptyModel({ name, references });
      const draft = { id, projectId: Number(projectId) || null, doc: model, revision: 0, assetId: Number(assetId) || null, savedRevision: assetId ? 0 : null, summary: null, hasModel: false, createdAt: now, updatedAt: now };
      await write(draft);
      prune().catch(() => {});
      return draft;
    },
    async list(projectId) {
      let entries = [];
      try { entries = await fs.readdir(root); } catch { return []; }
      const out = [];
      for (const id of entries) {
        const draft = await read(id);
        if (draft && (projectId == null || draft.projectId === Number(projectId))) out.push(metaOf(draft));
      }
      return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    /** Replace the document (+ compiled GLB). `baseRevision`, when given, must match: a stale writer is refused. */
    update(id, { doc, glb, summary, baseRevision, references, assetId, saved }) {
      return locked(id, async () => {
        const draft = await read(id);
        if (!draft) return { error: 'not found', status: 404 };
        if (baseRevision !== undefined && baseRevision !== null && Number(baseRevision) !== draft.revision) {
          return { error: `the draft changed (revision ${draft.revision}, you edited ${baseRevision}) - read it again`, status: 409, draft };
        }
        if (doc) draft.doc = normalizeModel(doc);
        if (references) draft.doc.references = normalizeReferences(references);
        if (glb) {
          await fs.mkdir(dirOf(id), { recursive: true });
          await fs.writeFile(path.join(dirOf(id), 'model.glb.tmp'), glb);
          await fs.rename(path.join(dirOf(id), 'model.glb.tmp'), path.join(dirOf(id), 'model.glb'));
          draft.hasModel = true;
        }
        if (summary) draft.summary = summary;
        if (doc || glb || references) draft.revision += 1;
        if (assetId) draft.assetId = Number(assetId);
        if (saved) draft.savedRevision = draft.revision;
        draft.updatedAt = new Date().toISOString();
        await write(draft);
        return { draft };
      });
    },
    glbPath: id => path.join(dirOf(id), 'model.glb'),
    async remove(id) {
      if (!ID.test(String(id))) return false;
      await fs.rm(dirOf(id), { recursive: true, force: true });
      return true;
    }
  };
}

/**
 * Mount the draft routes. onChange(draftMeta) is told about every new revision
 * (the app event stream carries it to an open Workspace).
 */
export function mountModelDrafts(app, { dataDir, onChange = () => {} }) {
  const store = createDraftStore(dataDir);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_GLB } });
  const base = '/api/meshes/modeling/drafts';
  const fail = (res, err) => res.status(500).json({ error: err?.message || String(err) });

  app.post(base, async (req, res) => {
    try {
      const { projectId, name, references, doc, assetId } = req.body || {};
      if (!projectId) return res.status(400).json({ error: 'projectId is required' });
      const draft = await store.create({ projectId, name, references, doc, assetId });
      res.json({ ...metaOf(draft), doc: draft.doc });
    } catch (err) { fail(res, err); }
  });

  app.get(base, async (req, res) => {
    try {
      res.json(await store.list(req.query.projectId ?? null));
    } catch (err) { fail(res, err); }
  });

  app.get(`${base}/:id`, async (req, res) => {
    const draft = await store.read(req.params.id);
    if (!draft) return res.status(404).json({ error: 'No such model draft' });
    res.json({ ...metaOf(draft), doc: draft.doc });
  });

  // multipart: doc (JSON text), summary (JSON text), model (the GLB),
  // baseRevision, references (JSON text), assetId, saved ('1').
  app.put(`${base}/:id`, upload.single('model'), async (req, res) => {
    try {
      const parse = (v) => { if (v === undefined || v === '') return undefined; return typeof v === 'string' ? JSON.parse(v) : v; };
      const result = await store.update(req.params.id, {
        doc: parse(req.body.doc),
        summary: parse(req.body.summary),
        references: parse(req.body.references),
        glb: req.file?.buffer || null,
        baseRevision: req.body.baseRevision,
        assetId: req.body.assetId,
        saved: req.body.saved === '1' || req.body.saved === 'true'
      });
      if (result.error) return res.status(result.status).json({ error: result.error, revision: result.draft?.revision });
      const meta = metaOf(result.draft);
      onChange(meta);
      res.json(meta);
    } catch (err) { fail(res, err); }
  });

  app.get(`${base}/:id/model.glb`, async (req, res) => {
    const draft = await store.read(req.params.id);
    if (!draft?.hasModel) return res.status(404).json({ error: 'This draft has no model yet' });
    res.setHeader('Cache-Control', 'no-store');
    res.type('model/gltf-binary');
    res.sendFile(store.glbPath(draft.id));
  });

  app.delete(`${base}/:id`, async (req, res) => {
    try {
      res.json({ deleted: await store.remove(req.params.id) });
    } catch (err) { fail(res, err); }
  });
  return store;
}
