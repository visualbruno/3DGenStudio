import { StudioError } from './client.js'

const isId = value => Number.isSafeInteger(value) && value > 0
const isProject = project => isId(project?.id) && typeof project.name === 'string'
const isAsset = asset => isId(asset?.id) && typeof asset.type === 'string'
const libraryCollections = ['images', 'meshes', 'brushes', 'trees', 'vfx', 'buildings']

function validateList(value, isRecord, operation) {
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new StudioError('INVALID_RESPONSE', operation)
  }
  return value
}

export function createInventory(get) {
  const projects = {
    async list() {
      return validateList(await get('/api/projects'), isProject, 'GET /api/projects')
    },

    async get(id) {
      if (!isId(id)) throw new StudioError('INVALID_ARGUMENT', 'projects.get')
      const path = `/api/projects/${id}`
      const project = await get(path)
      if (!isProject(project) || project.id !== id) {
        throw new StudioError('INVALID_RESPONSE', `GET ${path}`)
      }
      return project
    },

    async summary(id) {
      const project = await projects.get(id)
      const rows = await assets.list({ projectId: id, includeChildren: true })
      const seen = new Set()
      const pairs = []
      for (const { id, type } of rows) {
        if (seen.has(id)) continue
        seen.add(id)
        pairs.push({ id, type })
      }
      return { id: project.id, name: project.name, assets: pairs }
    },
  }

  const assets = {
    async list(options) {
      const { projectId, includeChildren } = options ?? {}
      if (!isId(projectId) || (includeChildren !== undefined && typeof includeChildren !== 'boolean')) {
        throw new StudioError('INVALID_ARGUMENT', 'assets.list')
      }
      const query = new URLSearchParams({ projectId: String(projectId) })
      if (includeChildren !== undefined) query.set('includeChildren', String(includeChildren))
      return validateList(await get(`/api/assets?${query}`), isAsset, 'GET /api/assets')
    },

    async listLibrary() {
      const library = await get('/api/assets/library')
      if (!library || !libraryCollections.every(key => Array.isArray(library[key]))) {
        throw new StudioError('INVALID_RESPONSE', 'GET /api/assets/library')
      }
      return library
    },
  }

  return { projects, assets }
}
