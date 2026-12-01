export const MAX_PAYMENT_PROOF_FILES: number
export const MAX_PAYMENT_PROOF_BYTES: number
export const MAX_PAYMENT_PROOF_TOTAL_BYTES: number
export function paymentProofMime(file: Pick<File, 'name' | 'type'>): string
