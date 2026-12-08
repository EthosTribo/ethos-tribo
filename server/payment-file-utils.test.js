import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectPaymentProof, MAX_PAYMENT_PROOF_BYTES, safePaymentFileName, validatePaymentProofBatch } from './payment-file-utils.js'
import { MAX_PAYMENT_PROOF_FILES, MAX_PAYMENT_PROOF_TOTAL_BYTES, paymentProofMime } from '../shared/payment-proof-limits.js'

test('accepts supported file signatures only when the declared MIME matches', () => {
  const samples = [
    [Buffer.from([0xff, 0xd8, 0xff, 0x00]), 'image/jpeg'],
    [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
    [Buffer.from('RIFF0000WEBP'), 'image/webp'],
    [Buffer.from('%PDF-1.7'), 'application/pdf']
  ]
  for (const [buffer, mime] of samples) assert.deepEqual(inspectPaymentProof(buffer, mime), { contentType: mime, size: buffer.length })
  assert.throws(() => inspectPaymentProof(Buffer.from('%PDF-1.7'), 'image/png'), /JPG, PNG, WEBP ou PDF/)
  assert.throws(() => inspectPaymentProof(Buffer.from('not an image'), 'image/jpeg'), /JPG, PNG, WEBP ou PDF/)
})

test('rejects empty and oversized proof files', () => {
  assert.throws(() => inspectPaymentProof(Buffer.alloc(0), 'image/jpeg'), /até 10 MB/)
  assert.throws(() => inspectPaymentProof(Buffer.alloc(MAX_PAYMENT_PROOF_BYTES + 1), 'image/jpeg'), /até 10 MB/)
})

test('sanitizes proof file names without interpreting markup', () => {
  assert.equal(safePaymentFileName('../comprovante.pdf'), '_comprovante.pdf')
  assert.equal(safePaymentFileName('<script>alert(1)</script>'), '<script>alert(1)<_script>')
  assert.equal(safePaymentFileName('  '), 'comprovante')
})

test('shares supported formats and per-file limits with the multi-file flow', () => {
  assert.equal(MAX_PAYMENT_PROOF_FILES, 3)
  assert.equal(MAX_PAYMENT_PROOF_BYTES, 10 * 1024 * 1024)
  assert.equal(MAX_PAYMENT_PROOF_TOTAL_BYTES, 30 * 1024 * 1024)
  assert.equal(paymentProofMime({ name: 'pagamento.JPG', type: '' }), 'image/jpeg')
  assert.equal(paymentProofMime({ name: 'recibo.pdf', type: 'application/pdf' }), 'application/pdf')
  assert.equal(paymentProofMime({ name: 'arquivo.exe', type: '' }), '')
})

test('validates single and multiple payment proof batches and rejects unsafe limits', () => {
  const file = (uploadId, fileSize = 100, contentType = 'image/png') => ({
    uploadId, fileName: `${uploadId}.png`, contentType, fileSize
  })
  assert.deepEqual(validatePaymentProofBatch([file('one')]), { totalSize: 100 })
  assert.deepEqual(validatePaymentProofBatch([file('one'), file('two'), file('three')]), { totalSize: 300 })
  assert.throws(() => validatePaymentProofBatch([]), /1 a 3/)
  assert.throws(() => validatePaymentProofBatch([file('one'), file('two'), file('three'), file('four')]), /1 a 3/)
  assert.throws(() => validatePaymentProofBatch([file('same'), file('same')]), /arquivos diferentes/)
  assert.throws(() => validatePaymentProofBatch([file('bad', 100, 'application/x-executable')]), /JPG, PNG, WEBP ou PDF/)
  assert.throws(() => validatePaymentProofBatch([file('large', MAX_PAYMENT_PROOF_BYTES + 1)]), /até 10 MB/)
})
