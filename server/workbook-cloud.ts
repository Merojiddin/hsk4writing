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
import sharp from 'sharp'
import { MAX_PICTURE_EDGE, toCloudWorkbook, validateWorkbook } from '../src/hsk/data.js'
import type { Workbook } from '../src/hsk/data.js'

const POINTER = 'published/current.json'
const LIMIT = 100 * 1024 * 1024
const WINDOW = 15 * 60 * 1000
// New workbooks are bound to their base revision. Legacy snapshots lack this directory.
const snapshotPattern = /^(?:snapshots\/|workbooks\/([a-f0-9]{64})\/)[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/
type Publication = {
  pathname: string
  savedAt: string
  previous?: string
  pictureEdgeLimit?: number
  sourceUpload?: string
}
type CurrentPublication = Publication & { revision: string }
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
    (value.sourceUpload !== undefined &&
      (typeof value.sourceUpload !== 'string' || !snapshotPattern.test(value.sourceUpload))) ||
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

function workbookPath(revision: string | null) {
  return `workbooks/${revisionDirectory(revision)}/${randomUUID()}.json`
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
  const pathname = workbookPath(expected)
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

async function compactPicture(image: string) {
  const separator = image.indexOf(',')
  const buffer = Buffer.from(image.slice(separator + 1), 'base64')
  const raster = buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    ['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6)) ||
    (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP')
  if (!raster) throw new Error('Invalid picture signature')
  const decoder = sharp(buffer)
  const { format, width, height } = await decoder.metadata()
  if (image.slice(0, separator) !== `data:image/${format};base64` || !width || !height)
    throw new Error('Invalid picture format')
  if (Math.max(width, height) <= MAX_PICTURE_EDGE) {
    // Verify it decodes before trusting this copy as the only recoverable workbook.
    await decoder.raw().toBuffer()
    return image
  }
  const thumbnail = decoder.autoOrient().resize({
    width: MAX_PICTURE_EDGE,
    height: MAX_PICTURE_EDGE,
    fit: 'inside',
    withoutEnlargement: true,
  })
  const outputFormat = format === 'jpeg' ? 'jpeg' : 'webp'
  const encoded = await thumbnail.toFormat(outputFormat, { quality: 82 }).toBuffer()
  return `data:image/${outputFormat};base64,${encoded.toString('base64')}`
}

async function readStoredWorkbook(path: string, oldestUpload = 0) {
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
    let resized = 0
    for (const set of workbook.sets)
      for (const picture of set.pictures) {
        if (!picture.image) continue
        const compact = await compactPicture(picture.image)
        if (compact !== picture.image) {
          picture.image = compact
          resized++
        }
      }
    return { workbook, resized, uploadedAt: snapshot.blob.uploadedAt }
  } catch {
    throw new CloudHttpError(400, 'invalid_snapshot')
  }
}

async function stageCompactWorkbook(workbook: Workbook, baseRevision: string | null) {
  const pathname = workbookPath(baseRevision)
  await put(pathname, JSON.stringify(validateWorkbook(workbook)), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: 'application/json',
  })
  return pathname
}

async function commitPublication(current: CurrentPublication | null, next: Publication) {
  try {
    const result = await put(
      POINTER,
      JSON.stringify({ ...next, pictureEdgeLimit: MAX_PICTURE_EDGE }),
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
    if (current && current.pathname !== next.pathname && current.pathname.startsWith('workbooks/'))
      await del(current.pathname).catch(() => undefined)
    return { revision: result.etag, savedAt: next.savedAt }
  } catch (error) {
    if (
      error instanceof BlobPreconditionFailedError ||
      (!current && (await currentPublication()))
    )
      throw new CloudHttpError(409, 'conflict')
    throw error
  }
}

export async function publishCloudUpload(path: unknown, revision: unknown) {
  const expected = expectedRevision(revision)
  if (typeof path !== 'string') throw new CloudHttpError(400, 'invalid_request')
  const match = snapshotPattern.exec(path)
  if (!match) throw new CloudHttpError(400, 'invalid_request')
  const current = await currentPublication()
  if (current && (current.pathname === path || current.sourceUpload === path))
    return { revision: current.revision, savedAt: current.savedAt }
  if ((current?.revision ?? null) !== expected || (match[1] && match[1] !== revisionDirectory(expected)))
    throw new CloudHttpError(409, 'conflict')
  const { workbook, resized } = await readStoredWorkbook(path, Date.now() - WINDOW)
  const pathname = resized ? await stageCompactWorkbook(workbook, expected) : path
  const result = await commitPublication(current, {
    pathname,
    savedAt: new Date().toISOString(),
    // Older clients retry with their original upload path after a lost response.
    ...(resized ? { sourceUpload: path } : {}),
  })
  if (resized && match[1]) await del(path).catch(() => undefined)
  return result
}

/** Reclaim abandoned uploads, old legacy revisions, and failed retirements. */
export async function cleanCloudSnapshots() {
  const cutoff = Date.now() - 60 * 60 * 1000
  const current = await currentPublication()
  if (!current) return 0
  let inspected = current.pictureEdgeLimit === MAX_PICTURE_EDGE
    ? undefined
    : await readStoredWorkbook(current.pathname)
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
        inspected ??= await readStoredWorkbook(current.pathname)
        await del(expired.map((file) => file.pathname))
        deleted += expired.length
      }
      if (!page.hasMore) break
      if (!page.cursor || page.cursor === cursor) throw new Error('Invalid workbook list cursor')
      cursor = page.cursor
    } while (cursor)
  }
  if (inspected && current.pictureEdgeLimit !== MAX_PICTURE_EDGE) {
    // Free obsolete files before allocating the replacement in a quota-limited store.
    const pathname = inspected.resized
      ? await stageCompactWorkbook(inspected.workbook, current.revision)
      : current.pathname
    await commitPublication(current, {
      pathname,
      savedAt: current.savedAt,
      ...(current.sourceUpload ? { sourceUpload: current.sourceUpload } : {}),
    })
    if (pathname !== current.pathname && current.pathname.startsWith('snapshots/') &&
        inspected.uploadedAt.getTime() < cutoff) {
      // An expired legacy upload can no longer be published by another editor.
      await del(current.pathname)
      deleted++
    }
  }
  return deleted
}
