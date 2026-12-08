import { MAX_EVENT_IMAGE_BYTES } from '../shared/event-image-limits.js'

const MIME_SIGNATURES = [
  { mime: 'image/jpeg', matches: bytes => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { mime: 'image/png', matches: bytes => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', matches: bytes => bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' }
]

export function inspectEventImage(buffer, declaredMime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1 || buffer.length > MAX_EVENT_IMAGE_BYTES) {
    throw new RangeError('A foto deve ter até 5 MB.')
  }
  const actual = MIME_SIGNATURES.find(signature => signature.matches(buffer))
  if (!actual || actual.mime !== declaredMime) {
    throw new TypeError('A foto precisa ser um JPG, PNG ou WEBP válido.')
  }
  return { contentType: actual.mime, size: buffer.length }
}
