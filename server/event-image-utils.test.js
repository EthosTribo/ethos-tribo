import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_EVENT_IMAGE_BYTES } from '../shared/event-image-limits.js'
import { inspectEventImage } from './event-image-utils.js'

test('accepts supported event photo signatures only when the declared MIME matches', () => {
  const samples = [
    [Buffer.from([0xff, 0xd8, 0xff, 0x00]), 'image/jpeg'],
    [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
    [Buffer.from('RIFF0000WEBP'), 'image/webp']
  ]
  for (const [buffer, mime] of samples) {
    assert.deepEqual(inspectEventImage(buffer, mime), { contentType: mime, size: buffer.length })
  }
  assert.throws(() => inspectEventImage(Buffer.from('not an image'), 'image/jpeg'), /JPG, PNG ou WEBP/)
  assert.throws(() => inspectEventImage(Buffer.from('%PDF-1.7'), 'application/pdf'), /JPG, PNG ou WEBP/)
})

test('rejects empty and oversized event photos', () => {
  assert.throws(() => inspectEventImage(Buffer.alloc(0), 'image/jpeg'), /até 5 MB/)
  assert.throws(() => inspectEventImage(Buffer.alloc(MAX_EVENT_IMAGE_BYTES + 1), 'image/jpeg'), /até 5 MB/)
})
