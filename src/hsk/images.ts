import { MAX_IMAGE_BYTES, MAX_PICTURE_EDGE } from './data'
import type { Workbook } from './data'

async function resizeImage(data: string): Promise<string> {
  const image = new Image()
  image.src = data
  await image.decode()
  const width = image.naturalWidth
  const height = image.naturalHeight
  if (!width || !height) throw new Error('Invalid picture dimensions.')
  const longest = Math.max(width, height)
  if (longest <= MAX_PICTURE_EDGE) return data

  const scale = MAX_PICTURE_EDGE / longest
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Picture resizing is unavailable.')
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const format = data.startsWith('data:image/jpeg;') ? 'image/jpeg' : 'image/webp'
  const result = canvas.toDataURL(format, 0.82)
  if (!result.startsWith('data:image/')) throw new Error('Could not encode picture.')
  return result
}

/** Return the original workbook when all pictures fit. Decode one picture at a time. */
export async function resizeWorkbookImages(workbook: Workbook): Promise<Workbook> {
  const sets = workbook.sets.slice()
  for (const [setIndex, set] of workbook.sets.entries()) {
    const pictures = set.pictures.slice()
    for (const [index, picture] of set.pictures.entries()) {
      if (!picture.image) continue
      const image = await resizeImage(picture.image)
      if (image !== picture.image) pictures[index] = { ...picture, image }
    }
    if (pictures.some((picture, index) => picture !== set.pictures[index])) {
      sets[setIndex] = { ...set, pictures }
    }
  }
  return sets.some((set, index) => set !== workbook.sets[index]) ? { ...workbook, sets } : workbook
}

/** Inspect image bytes because some devices label JPGs as image/jpg or omit their MIME type. */
export async function readExerciseImage(file: File): Promise<string> {
  if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
    throw new Error('Invalid image size.')
  }
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const startsWith = (signature: number[], offset = 0) =>
    signature.every((value, index) => bytes[offset + index] === value)
  const type = startsWith([0xff, 0xd8, 0xff])
    ? 'image/jpeg'
    : startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      ? 'image/png'
      : startsWith([0x47, 0x49, 0x46, 0x38]) &&
          (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
        ? 'image/gif'
        : startsWith([0x52, 0x49, 0x46, 0x46]) &&
            startsWith([0x57, 0x45, 0x42, 0x50], 8)
          ? 'image/webp'
          : null
  if (!type) throw new Error('Unsupported image format.')
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.onabort = () => reject(new Error('Image reading was interrupted.'))
    reader.readAsDataURL(new Blob([file], { type }))
  })
  return resizeImage(data)
}
