import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectPaymentProof, MAX_PAYMENT_PROOF_BYTES, safePaymentFileName } from './payment-file-utils.js'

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
  assert.throws(() => inspectPaymentProof(Buffer.alloc(0), 'image/jpeg'), /até 5 MB/)
  assert.throws(() => inspectPaymentProof(Buffer.alloc(MAX_PAYMENT_PROOF_BYTES + 1), 'image/jpeg'), /até 5 MB/)
})

test('sanitizes proof file names without interpreting markup', () => {
  assert.equal(safePaymentFileName('../comprovante.pdf'), '_comprovante.pdf')
  assert.equal(safePaymentFileName('<script>alert(1)</script>'), '<script>alert(1)<_script>')
  assert.equal(safePaymentFileName('  '), 'comprovante')
})
