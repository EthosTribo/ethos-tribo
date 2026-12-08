export const MAX_PAYMENT_PROOF_FILES = 3
export const MAX_PAYMENT_PROOF_BYTES = 10 * 1024 * 1024
export const MAX_PAYMENT_PROOF_TOTAL_BYTES = MAX_PAYMENT_PROOF_FILES * MAX_PAYMENT_PROOF_BYTES

const MIME_TYPES = new Map([
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['pdf', 'application/pdf']
])

export function paymentProofMime(file) {
  if (['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.type)) return file.type
  const extension = String(file.name || '').toLowerCase().split('.').pop()
  return MIME_TYPES.get(extension) || ''
}
