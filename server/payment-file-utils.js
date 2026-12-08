import { MAX_PAYMENT_PROOF_BYTES, MAX_PAYMENT_PROOF_FILES, MAX_PAYMENT_PROOF_TOTAL_BYTES } from '../shared/payment-proof-limits.js'

const MIME_SIGNATURES = [
  { mime: 'image/jpeg', matches: bytes => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { mime: 'image/png', matches: bytes => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', matches: bytes => bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' },
  { mime: 'application/pdf', matches: bytes => bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-' }
]

export { MAX_PAYMENT_PROOF_BYTES }

export function inspectPaymentProof(buffer, declaredMime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1 || buffer.length > MAX_PAYMENT_PROOF_BYTES) {
    throw new RangeError('O comprovante deve ter até 10 MB.')
  }
  const actual = MIME_SIGNATURES.find(signature => signature.matches(buffer))
  if (!actual || actual.mime !== declaredMime) {
    throw new TypeError('O arquivo precisa ser um JPG, PNG, WEBP ou PDF válido.')
  }
  return { contentType: actual.mime, size: buffer.length }
}

export function validatePaymentProofBatch(files) {
  const allowedTypes = new Set(MIME_SIGNATURES.map(signature => signature.mime))
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_PAYMENT_PROOF_FILES) {
    throw new RangeError('Envie de 1 a 3 comprovantes.')
  }
  const uploadIds = new Set()
  let totalSize = 0
  for (const file of files) {
    if (!file || typeof file.uploadId !== 'string' || uploadIds.has(file.uploadId)) {
      throw new TypeError('Os comprovantes devem ser arquivos diferentes.')
    }
    if (typeof file.fileName !== 'string' || !file.fileName.trim()
      || !allowedTypes.has(file.contentType)) {
      throw new TypeError('Cada arquivo deve ser um JPG, PNG, WEBP ou PDF válido.')
    }
    if (!Number.isInteger(file.fileSize) || file.fileSize < 1 || file.fileSize > MAX_PAYMENT_PROOF_BYTES) {
      throw new RangeError('Cada comprovante deve ter até 10 MB.')
    }
    uploadIds.add(file.uploadId)
    totalSize += file.fileSize
  }
  if (totalSize > MAX_PAYMENT_PROOF_TOTAL_BYTES) {
    throw new RangeError('O tamanho total dos comprovantes não pode ultrapassar 30 MB.')
  }
  return { totalSize }
}

export function safePaymentFileName(value) {
  const name = String(value ?? '').replace(/[/\\]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return (name.replace(/^\.+/, '') || 'comprovante').slice(0, 120)
}
