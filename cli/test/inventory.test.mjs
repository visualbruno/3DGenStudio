import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Studio } from '../studio.js'
import { fixture, json } from './fixture.mjs'

const id = 1797546717000
const projects = [{ id, name: 'Props', description: 'First' }, { id: id + 1, name: 'Props' }]
const assets = [
  { id: 7, type: 'mesh', children: [{ id: 8, type: 'mesh' }, { id: 10, type: 'mesh' }] },
  { id: 8, type: 'mesh', parentId: 7 },
  { id: 8, type: 'image', parentId: 7 },
  { id: 9, type: 'image', parentId: 99 },
]
const library = {
  images: [{ id: 'library:9', assetId: 9, type: 'image', filename: 'image.png' }],
  meshes: [{ id: 'library:7', assetId: 7, type: 'mesh', filename: 'mesh.glb' }],
  brushes: [{ id: 'library:11', assetId: 11, type: 'brush', filename: 'brush.png' }],
  trees: [{ id: 'library:12', assetId: 12, type: 'tree', filename: 'tree.json' }],
  vfx: [{ id: 'library:13', assetId: 13, type: 'vfx', filename: 'effect.json' }],
  buildings: [{ id: 'library:14', assetId: 14, type: 'building', filename: 'building.json' }],
}

async function connect(t, routes) {
  const { origin, requests } = await fixture(t, (req, res) => {
    if (req.url === '/api/health') return json(res, { ok: true, mode: 'desktop', version: '' })
    if (Object.hasOwn(routes, req.url)) return json(res, routes[req.url])
    json(res, { error: 'Not found' }, 404)
  })
  const studio = await Studio.connect({ baseUrl: origin })
  requests.length = 0
  return { studio, requestsAfterConnect: requests }
}

test('summary reads project first and counts every unique linked top-level ID in server order', async t => {
  const { studio, requestsAfterConnect } = await connect(t, {
    '/api/projects/1797546717000': projects[0],
    '/api/assets?projectId=1797546717000&includeChildren=true': assets,
  })
  assert.deepEqual(await studio.projects.summary(id), {
    id, name: 'Props', assets: [{ id: 7, type: 'mesh' }, { id: 8, type: 'mesh' }, { id: 9, type: 'image' }],
  })
  assert.deepEqual(requestsAfterConnect, [
    'GET /api/projects/1797546717000',
    'GET /api/assets?projectId=1797546717000&includeChildren=true',
  ])
  for (const projectId of [undefined, null, 0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(studio.assets.list({ projectId }), { code: 'INVALID_ARGUMENT' })
    await assert.rejects(studio.projects.summary(projectId), { code: 'INVALID_ARGUMENT' })
    await assert.rejects(studio.projects.get(projectId), { code: 'INVALID_ARGUMENT' })
  }
  await assert.rejects(studio.assets.list(), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(studio.assets.list(null), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(studio.assets.list({ projectId: id, includeChildren: 'true' }), { code: 'INVALID_ARGUMENT' })
  assert.equal(requestsAfterConnect.length, 2)
})

test('project list preserves duplicate names, identity and full records', async t => {
  const { studio, requestsAfterConnect } = await connect(t, {
    '/api/projects': projects,
    '/api/projects/1797546717000': projects[0],
  })
  assert.deepEqual(await studio.projects.list(), projects)
  assert.deepEqual(await studio.projects.get(id), projects[0])
  assert.deepEqual(requestsAfterConnect, ['GET /api/projects', 'GET /api/projects/1797546717000'])
})

test('project list preserves an empty array', async t => {
  const { studio } = await connect(t, { '/api/projects': [] })
  assert.deepEqual(await studio.projects.list(), [])
})

test('a missing project stops summary without requesting assets', async t => {
  const { studio, requestsAfterConnect } = await connect(t, {})
  await assert.rejects(studio.projects.summary(id), { code: 'NOT_FOUND', status: 404 })
  assert.deepEqual(requestsAfterConnect, ['GET /api/projects/1797546717000'])
})

test('default asset reads preserve records and only send projectId', async t => {
  const { studio, requestsAfterConnect } = await connect(t, {
    '/api/assets?projectId=1797546717000': assets,
    '/api/assets?projectId=1797546717000&includeChildren=true': assets,
    '/api/assets?projectId=1797546717000&includeChildren=false': assets,
  })
  assert.deepEqual(await studio.assets.list({ projectId: id }), assets)
  assert.deepEqual(await studio.assets.list({ projectId: id, includeChildren: true }), assets)
  assert.deepEqual(await studio.assets.list({ projectId: id, includeChildren: false }), assets)
  assert.deepEqual(requestsAfterConnect, [
    'GET /api/assets?projectId=1797546717000',
    'GET /api/assets?projectId=1797546717000&includeChildren=true',
    'GET /api/assets?projectId=1797546717000&includeChildren=false',
  ])
})

test('empty inventories produce an empty assets array', async t => {
  const { studio } = await connect(t, {
    '/api/projects/1797546717000': projects[0],
    '/api/assets?projectId=1797546717000&includeChildren=true': [],
  })
  assert.deepEqual(await studio.projects.summary(id), { id, name: 'Props', assets: [] })
})

test('library preserves all six collections on the separate library route', async t => {
  const { studio, requestsAfterConnect } = await connect(t, { '/api/assets/library': library })
  assert.deepEqual(await studio.assets.listLibrary(), library)
  assert.deepEqual(requestsAfterConnect, ['GET /api/assets/library'])
})

test('malformed project, asset and library lists raise INVALID_RESPONSE', async t => {
  const { studio } = await connect(t, {
    '/api/projects': { projects },
    '/api/projects/1797546717000': { id, name: 'Props' },
    '/api/assets?projectId=1797546717000': null,
    '/api/assets?projectId=1797546717000&includeChildren=true': [{ id: 7 }],
    '/api/assets/library': { ...library, buildings: null },
  })
  await assert.rejects(studio.projects.list(), { code: 'INVALID_RESPONSE' })
  await assert.rejects(studio.assets.list({ projectId: id }), { code: 'INVALID_RESPONSE' })
  await assert.rejects(studio.projects.summary(id), { code: 'INVALID_RESPONSE' })
  await assert.rejects(studio.assets.listLibrary(), { code: 'INVALID_RESPONSE' })
})

test('a malformed or mismatched project identity stops a summary', async t => {
  const { studio, requestsAfterConnect } = await connect(t, {
    '/api/projects/1797546717000': { id: id + 1, name: 'Props' },
  })
  await assert.rejects(studio.projects.summary(id), { code: 'INVALID_RESPONSE' })
  assert.deepEqual(requestsAfterConnect, ['GET /api/projects/1797546717000'])
})
