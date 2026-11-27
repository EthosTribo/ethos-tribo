const MIME_SIGNATURES = [
  { mime: 'image/jpeg', matches: bytes => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { mime: 'image/png', matches: bytes => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', matches: bytes => bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' },
  { mime: 'application/pdf', matches: bytes => bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-' }
]

export const MAX_PAYMENT_PROOF_BYTES = 5 * 1024 * 1024

export function inspectPaymentProof(buffer, declaredMime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1 || buffer.length > MAX_PAYMENT_PROOF_BYTES) {
    throw new RangeError('O comprovante deve ter até 5 MB.')
  }
  const actual = MIME_SIGNATURES.find(signature => signature.matches(buffer))
  if (!actual || actual.mime !== declaredMime) {
    throw new TypeError('O arquivo precisa ser um JPG, PNG, WEBP ou PDF válido.')
  }
  return { contentType: actual.mime, size: buffer.length }
}

export function safePaymentFileName(value) {
  const name = String(value ?? '').replace(/[/\\]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return (name.replace(/^\.+/, '') || 'comprovante').slice(0, 120)
}
