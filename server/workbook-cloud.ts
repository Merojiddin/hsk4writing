import { createHash, randomUUID } from 'node:crypto'
import {
  get,
  put,
  list,
  del,
  issueSignedToken,
  presignUrl,
  BlobPreconditionFailedError,
} from '@vercel/blob'
import { toCloudWorkbook, validateWorkbook } from '../src/hsk/data.js'

const POINTER = 'published/current.json'
const LIMIT = 100 * 1024 * 1024
const WINDOW = 15 * 60 * 1000
// New workbooks are bound to their base revision. Legacy snapshots lack this directory.
const snapshotPattern = /^(?:snapshots\/|workbooks\/([a-f0-9]{64})\/)[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/
type Publication = { pathname: string; savedAt: string; previous?: string }
export class CloudHttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}

async function currentPublication() {
  const result = await get(POINTER, { access: 'private', useCache: false })
  if (!result) return null
  if (!result.stream) throw new Error('Missing publication stream')
  const value = (await new Response(result.stream).json()) as Publication
  if (
    !value || typeof value.pathname !== 'string' || !snapshotPattern.test(value.pathname) ||
    typeof value.savedAt !== 'string' || !Number.isFinite(Date.parse(value.savedAt)) ||
    (value.previous !== undefined &&
      (typeof value.previous !== 'string' || !snapshotPattern.test(value.previous) ||
       value.previous === value.pathname)) ||
    !result.blob.etag
  )
    throw new Error('Invalid publication pointer')
  return { ...value, revision: result.blob.etag }
}

function expectedRevision(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !value || value.length > 128)
    throw new CloudHttpError(400, 'invalid_request')
  return value
}

function revisionDirectory(revision: string | null) {
  return createHash('sha256').update(JSON.stringify(revision)).digest('hex')
}

export async function readCloudWorkbook() {
  const current = await currentPublication()
  if (!current) return { revision: null, downloadUrl: null }
  const token = await issueSignedToken({
    pathname: current.pathname,
    operations: ['get'],
    validUntil: Date.now() + WINDOW,
  })
  const { presignedUrl } = await presignUrl(token, {
    pathname: current.pathname,
    operation: 'get',
    access: 'private',
    useCache: false,
  })
  return {
    revision: current.revision,
    savedAt: current.savedAt,
    downloadUrl: presignedUrl,
  }
}

export async function prepareCloudUpload(revision: unknown) {
  const expected = expectedRevision(revision)
  const current = await currentPublication()
  if ((current?.revision ?? null) !== expected)
    throw new CloudHttpError(409, 'conflict')
  const pathname = `workbooks/${revisionDirectory(expected)}/${randomUUID()}.json`
  const constraints = {
    pathname,
    operations: ['put'] as ['put'],
    validUntil: Date.now() + WINDOW,
    maximumSizeInBytes: LIMIT,
    allowedContentTypes: ['application/json'],
  }
  const token = await issueSignedToken(constraints)
  const { presignedUrl } = await presignUrl(token, {
    ...constraints,
    operation: 'put',
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: false,
  })
  return { pathname, uploadUrl: presignedUrl }
}

async function verifyStoredWorkbook(path: string, oldestUpload = 0) {
  const snapshot = await get(path, { access: 'private', useCache: false })
  if (
    !snapshot?.stream ||
    snapshot.blob.size > LIMIT ||
    !(snapshot.blob.uploadedAt.getTime() >= oldestUpload)
  )
    throw new CloudHttpError(400, 'invalid_snapshot')
  try {
    const bytes = await new Response(snapshot.stream).arrayBuffer()
    if (!bytes.byteLength || bytes.byteLength > LIMIT)
      throw new Error('Invalid size')
    const workbook = toCloudWorkbook(
      validateWorkbook(JSON.parse(new TextDecoder().decode(bytes))),
    )
    if (workbook.sets.length !== 45) throw new Error('Expected all sets')
    // JSON snapshots cannot smuggle URLs, SVG, or invalid image signatures.
    for (const set of workbook.sets)
      for (const picture of set.pictures) {
        if (!picture.image) continue
        const [prefix, encoded] = picture.image.split(',')
        const bytes = Buffer.from(encoded, 'base64')
        const valid = prefix.includes('/png;')
          ? bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : prefix.includes('/jpeg;')
            ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            : prefix.includes('/gif;')
              ? ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())
              : bytes.subarray(0, 4).toString() === 'RIFF' &&
                bytes.subarray(8, 12).toString() === 'WEBP'
        if (!valid) throw new Error('Invalid image')
      }
  } catch {
    throw new CloudHttpError(400, 'invalid_snapshot')
  }
}

export async function publishCloudUpload(path: unknown, revision: unknown) {
  const expected = expectedRevision(revision)
  if (typeof path !== 'string') throw new CloudHttpError(400, 'invalid_request')
  const match = snapshotPattern.exec(path)
  if (!match) throw new CloudHttpError(400, 'invalid_request')
  const current = await currentPublication()
  // A lost HTTP response can be retried without making a second revision.
  if (current?.pathname === path)
    return { revision: current.revision, savedAt: current.savedAt }
  if ((current?.revision ?? null) !== expected || (match[1] && match[1] !== revisionDirectory(expected)))
    throw new CloudHttpError(409, 'conflict')
  await verifyStoredWorkbook(path, Date.now() - WINDOW)
  const savedAt = new Date().toISOString()
  try {
    const result = await put(
      POINTER,
      JSON.stringify({ pathname: path, savedAt }),
      {
        access: 'private',
        addRandomSuffix: false,
        contentType: 'application/json',
        cacheControlMaxAge: 60,
        ...(current
          ? { allowOverwrite: true, ifMatch: current.revision }
          : { allowOverwrite: false }),
      },
    )
    // Only the winning writer retires its predecessor. A revision-bound file
    // cannot be published again after this change, even by a racing writer.
    if (current && current.pathname.startsWith('workbooks/'))
      await del(current.pathname).catch(() => undefined)
    return { revision: result.etag, savedAt }
  } catch (error) {
    if (
      error instanceof BlobPreconditionFailedError ||
      (!current && (await currentPublication()))
    )
      throw new CloudHttpError(409, 'conflict')
    throw error
  }
}

/** Reclaim abandoned uploads, old legacy revisions, and failed retirements. */
export async function cleanCloudSnapshots() {
  const cutoff = Date.now() - 60 * 60 * 1000
  const current = await currentPublication()
  if (!current) return 0
  let deleted = 0
  for (const prefix of ['snapshots/', 'workbooks/']) {
    let cursor: string | undefined
    do {
      const page = await list({ prefix, limit: 1000, cursor })
      const expired = page.blobs.filter((file) =>
        snapshotPattern.test(file.pathname) &&
        file.pathname !== current.pathname &&
        file.uploadedAt.getTime() < cutoff,
      )
      if (expired.length) {
        // A pointer alone does not prove the live workbook is recoverable.
        // Pay for this download only when there is actually something to retire.
        if (!deleted) await verifyStoredWorkbook(current.pathname)
        await del(expired.map((file) => file.pathname))
        deleted += expired.length
      }
      if (!page.hasMore) break
      if (!page.cursor || page.cursor === cursor) throw new Error('Invalid workbook list cursor')
      cursor = page.cursor
    } while (cursor)
  }
  return deleted
}
