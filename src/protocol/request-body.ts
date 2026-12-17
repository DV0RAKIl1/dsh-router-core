import type { IncomingMessage } from 'node:http'

/** V1 protocol request limit; an oversized body is drained without being buffered. */
export const MAX_V1_REQUEST_BYTES = 32 << 20

export type RequestBodyResult =
  | { ok: true; body: string }
  | { ok: false; reason: 'too_large' | 'aborted' | 'read_error' }

/** Read up to `limitBytes`; keep draining after overflow so the caller can return 413. */
export function readRequestBody(req: IncomingMessage, limitBytes: number): Promise<RequestBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let settled = false

    const finish = (result: RequestBodyResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    req.on('data', (chunk: Buffer) => {
      if (tooLarge || settled) return
      size += chunk.length
      if (size > limitBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      if (tooLarge) finish({ ok: false, reason: 'too_large' })
      else finish({ ok: true, body: Buffer.concat(chunks).toString('utf8') })
    })
    req.once('aborted', () => { finish({ ok: false, reason: 'aborted' }) })
    req.once('error', () => { finish({ ok: false, reason: 'read_error' }) })
  })
}
