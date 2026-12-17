export const MAX_INLINE_IMAGE_BYTES = 6 << 20

const DROPPED_IMAGE_TEXT = '[Image omitted by dsh-router: aggregate inline image data exceeded 6 MiB.]'

interface ImageCandidate {
  bytes: number
  replace: () => void
}

function recordDataImage(value: unknown, replace: () => void, candidates: ImageCandidate[]): void {
  if (typeof value !== 'string') return
  const comma = value.indexOf(',')
  if (comma < 0 || !/^data:image\/[^,]*;base64$/i.test(value.slice(0, comma))) return
  const payload = value.slice(comma + 1).replace(/\s/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 === 1) return
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const bytes = Math.floor(payload.length * 3 / 4) - padding
  if (bytes > 0) candidates.push({ bytes, replace })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function chatImages(body: Record<string, unknown>, candidates: ImageCandidate[]): void {
  if (!Array.isArray(body.messages)) return
  for (const rawMessage of body.messages) {
    const message = asRecord(rawMessage)
    if (!Array.isArray(message?.content)) continue
    for (const rawPart of message.content) {
      const part = asRecord(rawPart)
      if (part?.type !== 'image_url') continue
      const image = asRecord(part.image_url)
      const url = image?.url ?? part.image_url
      recordDataImage(url, () => {
        part.type = 'text'
        part.text = DROPPED_IMAGE_TEXT
        delete part.image_url
      }, candidates)
    }
  }
}

function responsesImages(body: Record<string, unknown>, candidates: ImageCandidate[]): void {
  if (!Array.isArray(body.input)) return
  for (const rawItem of body.input) {
    const item = asRecord(rawItem)
    if (!Array.isArray(item?.content)) continue
    for (const rawPart of item.content) {
      const part = asRecord(rawPart)
      if (part?.type !== 'input_image' && part?.type !== 'image_url') continue
      const image = asRecord(part.image_url)
      const url = image?.url ?? part.image_url
      recordDataImage(url, () => {
        part.type = 'input_text'
        part.text = DROPPED_IMAGE_TEXT
        delete part.image_url
        delete part.file_id
      }, candidates)
    }
  }
}

/** Drop oldest inline base64 images until the request's image payload is within budget. */
export function applyInlineImageBudget(
  body: unknown,
  protocol: 'chat' | 'responses',
): { removedImages: number; removedBytes: number; retainedBytes: number } {
  const root = asRecord(body)
  if (root === undefined) return { removedImages: 0, removedBytes: 0, retainedBytes: 0 }

  const candidates: ImageCandidate[] = []
  if (protocol === 'chat') chatImages(root, candidates)
  else responsesImages(root, candidates)

  let retainedBytes = candidates.reduce((total, image) => total + image.bytes, 0)
  let removedImages = 0
  let removedBytes = 0
  for (const image of candidates) {
    if (retainedBytes <= MAX_INLINE_IMAGE_BYTES) break
    image.replace()
    retainedBytes -= image.bytes
    removedBytes += image.bytes
    removedImages++
  }
  return { removedImages, removedBytes, retainedBytes }
}
