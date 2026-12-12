import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'vite'

const pointer = 'published/current.json'
const files = new Map()
const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
let revision = 0
let pagesListed = 0
let workbookReads = 0
let failDelete = false
class BlobPreconditionFailedError extends Error {}

globalThis.retentionTestBlob = {
  BlobPreconditionFailedError,
  async get(path) {
    const file = files.get(path)
    if (!file) return null
    if (path !== pointer) workbookReads++
    return { stream: new Blob([file.body]).stream(), blob: file }
  },
  async put(path, body, options) {
    assert.equal(path, pointer)
    if (options.ifMatch !== files.get(path)?.etag) throw new BlobPreconditionFailedError()
    const etag = `etag-${++revision}`
    files.set(path, { body, etag })
    return { etag }
  },
  async del(paths) {
    if (failDelete) throw new Error('Transient delete failure')
    for (const path of [paths].flat()) files.delete(path)
  },
  async list({ prefix, limit, cursor }) {
    assert.ok(['snapshots/', 'workbooks/'].includes(prefix))
    assert.equal(limit, 1000)
    pagesListed++
    const paths = [...files.keys()].filter(
      (path) => path.startsWith(prefix) && (!cursor || path > cursor),
    ).sort()
    // Small pages exercise real cursor traversal with a small test fixture.
    const page = paths.slice(0, 2)
    return {
      blobs: page.map((pathname) => ({ pathname, uploadedAt: files.get(pathname).uploadedAt })),
      hasMore: paths.length > page.length,
      cursor: page.at(-1),
    }
  },
  async issueSignedToken() { return 'mock-token' },
  async presignUrl() { return { presignedUrl: 'https://example.invalid/blob' } },
}

const server = await createServer({
  configFile: false,
  cacheDir: 'node_modules/.vite-retention-verification',
  server: { middlewareMode: true, ws: false },
  appType: 'custom',
  resolve: { alias: { '@vercel/blob': 'virtual:retention-test-blob' } },
  plugins: [{
    name: 'mock-vercel-blob',
    resolveId(id) { if (id === 'virtual:retention-test-blob') return '\0' + id },
    load(id) {
      if (id === '\0virtual:retention-test-blob')
        return 'export const { get, put, list, del, issueSignedToken, presignUrl, BlobPreconditionFailedError } = globalThis.retentionTestBlob'
    },
  }],
})

try {
  const { createWorkbook } = await server.ssrLoadModule('/src/hsk/data.ts')
  const cloud = await server.ssrLoadModule('/server/workbook-cloud.ts')
  const workbook = JSON.stringify(createWorkbook())
  const uploadSize = 90 * 1024 * 1024
  let peakBytes = 0
  function upload(path) {
    files.set(path, { body: workbook, size: uploadSize, uploadedAt: new Date() })
    peakBytes = Math.max(peakBytes, (files.size - Number(files.has(pointer))) * uploadSize)
  }
  const prepare = async (base) => {
    const { pathname } = await cloud.prepareCloudUpload(base)
    upload(pathname)
    return pathname
  }
  const publication = () => JSON.parse(files.get(pointer).body)
  let base = null
  let firstPath
  for (let index = 0; index < 15; index++) {
    const path = await prepare(base)
    firstPath ??= path
    const result = await cloud.publishCloudUpload(path, base)
    assert.deepEqual(await cloud.publishCloudUpload(path, base), result)
    assert.deepEqual([...files.keys()].sort(), [pointer, path].sort())
    assert.equal(publication().previous, undefined)
    assert.match(path, /^workbooks\/[0-9a-f]{64}\//)
    base = result.revision
  }
  assert.equal(peakBytes, 2 * uploadSize)
  assert.equal(pagesListed, 0)
  await assert.rejects(cloud.publishCloudUpload(firstPath, base), { status: 409 })

  const contenders = await Promise.all([prepare(base), prepare(base)])
  const results = await Promise.allSettled(contenders.map((path) => cloud.publishCloudUpload(path, base)))
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(results.find((result) => result.status === 'rejected').reason.status, 409)
  const winner = publication().pathname
  const pending = contenders.find((path) => path !== winner)
  assert.ok(files.has(winner) && files.has(pending))
  const retryBase = files.get(pointer).etag
  await assert.rejects(cloud.publishCloudUpload(pending, retryBase), { status: 409 })

  // A failed delete leaves the acknowledged live workbook intact and the old copy eligible for cleanup.
  const next = await prepare(retryBase)
  failDelete = true
  await cloud.publishCloudUpload(next, retryBase)
  failDelete = false
  assert.equal(publication().pathname, next)
  assert.ok(files.has(winner))

  const legacy = `snapshots/${randomUUID()}.json`
  upload(legacy)
  await cloud.publishCloudUpload(legacy, files.get(pointer).etag)
  assert.equal(publication().pathname, legacy)
  // Recreate the original pointer format in use before single-copy publication.
  const oldPrevious = `snapshots/${randomUUID()}.json`
  files.set(oldPrevious, { body: workbook, uploadedAt: old })
  files.get(pointer).body = JSON.stringify({ ...publication(), previous: oldPrevious })
  for (const path of [legacy, winner]) files.get(path).uploadedAt = old
  const unrelated = [`snapshots/exports/${randomUUID()}.json`, 'snapshots/notes.json',
    'snapshots/' + '-'.repeat(36) + '.json', `workbooks/not-a-base/${randomUUID()}.json`]
  for (const path of unrelated) files.set(path, { uploadedAt: old })
  const savedPointer = files.get(pointer)
  for (const invalid of [null, { ...publication(), previous: 'snapshots/notes.json' }, { pathname: oldPrevious }]) {
    if (invalid) files.set(pointer, { ...savedPointer, body: JSON.stringify(invalid) })
    else files.delete(pointer)
    if (invalid) await assert.rejects(cloud.cleanCloudSnapshots(), /Invalid publication pointer/)
    else assert.equal(await cloud.cleanCloudSnapshots(), 0)
    assert.equal(pagesListed, 0)
    files.set(pointer, savedPointer)
  }
  const publishedLegacy = files.get(legacy)
  for (const invalid of [null, { ...publishedLegacy, body: '{"sets":[]}' }]) {
    if (invalid) files.set(legacy, invalid)
    else files.delete(legacy)
    await assert.rejects(cloud.cleanCloudSnapshots(), { code: 'invalid_snapshot' })
    assert.ok(files.has(oldPrevious) && files.has(winner))
    files.set(legacy, publishedLegacy)
  }
  const beforeCleanup = workbookReads
  assert.equal(await cloud.cleanCloudSnapshots(), 2)
  assert.equal(workbookReads, beforeCleanup + 1)
  assert.ok(pagesListed > 1)
  assert.deepEqual([...files.keys()].sort(), [pointer, legacy, pending, ...unrelated].sort())
  assert.equal(await cloud.cleanCloudSnapshots(), 0)
  assert.equal(workbookReads, beforeCleanup + 1, 'an idle cleanup does not download the workbook')
  const migrated = await prepare(files.get(pointer).etag)
  await cloud.publishCloudUpload(migrated, files.get(pointer).etag)
  assert.equal(publication().previous, undefined)
  assert.equal(await cloud.cleanCloudSnapshots(), 1)
  assert.deepEqual([...files.keys()].sort(), [pointer, migrated, pending, ...unrelated].sort())
  const { default: cleanupHandler } = await server.ssrLoadModule('/api/cleanup.ts')
  const originalSecret = process.env.CRON_SECRET
  const invoke = async (method, authorization) => {
    const response = {
      setHeader() {},
      writeHead(status) { this.status = status; return this },
      end() {},
    }
    await cleanupHandler({ method, headers: { authorization } }, response)
    return response.status
  }
  try {
    const beforeRejected = pagesListed
    delete process.env.CRON_SECRET
    assert.equal(await invoke('GET', 'Bearer undefined'), 401)
    process.env.CRON_SECRET = 'local-test'
    assert.equal(await invoke('GET', 'Bearer wrong'), 401)
    assert.equal(await invoke('POST', 'Bearer local-test'), 405)
    assert.equal(pagesListed, beforeRejected)
    assert.equal(await invoke('GET', 'Bearer local-test'), 200)
  } finally {
    if (originalSecret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = originalSecret
  }
  console.log('Verified 15 edits retain one live workbook, with two files during an upload. Conflicts, retry, legacy migration, failed retirement, guarded cleanup and pagination passed.')
} finally {
  await server.close()
  delete globalThis.retentionTestBlob
}
