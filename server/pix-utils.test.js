import assert from 'node:assert/strict'
import test from 'node:test'
import { createPixPayload, crc16CcittFalse, isValidPixCrc } from '../shared/pix-utils.js'

test('CRC-16/CCITT-FALSE matches the standard 123456789 vector', () => {
  assert.equal(crc16CcittFalse('123456789'), '29B1')
})

test('creates a static BR Code with the event amount and a valid CRC', () => {
  const payload = createPixPayload({
    key: 'renan@example.com',
    amountCents: 12345,
    recipientName: 'ETHOS TRIBO',
    recipientCity: 'SAO PAULO'
  })

  assert.ok(payload.startsWith('000201010211'))
  assert.ok(payload.includes('5406123.45'))
  assert.ok(payload.includes('5802BR'))
  assert.ok(payload.includes('5911ETHOS TRIBO'))
  assert.ok(payload.includes('6009SAO PAULO'))
  assert.ok(payload.endsWith(`6304${crc16CcittFalse(payload.slice(0, -4))}`))
  assert.equal(isValidPixCrc(payload), true)
  assert.equal(isValidPixCrc(payload.slice(0, -1) + '0'), false)
})

test('rejects invalid key, amount, and merchant fields', () => {
  assert.throws(() => createPixPayload({ key: '', amountCents: 100, recipientName: 'ETHOS', recipientCity: 'SAO PAULO' }))
  assert.throws(() => createPixPayload({ key: 'pix@example.com', amountCents: 0, recipientName: 'ETHOS', recipientCity: 'SAO PAULO' }))
  assert.throws(() => createPixPayload({ key: 'pix@example.com', amountCents: 100, recipientName: '', recipientCity: 'SAO PAULO' }))
})
