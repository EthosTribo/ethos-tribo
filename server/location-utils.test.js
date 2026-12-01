import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeLocation } from './location-utils.js'

test('preserves a manually entered location without a Google place ID', () => {
  assert.deepEqual(normalizeLocation({
    location: '  Portão de encontro  ',
    locationPlaceId: ''
  }), {
    location: 'Portão de encontro',
    location_place_id: ''
  })
})

test('stores a Google place ID alongside the community location reference', () => {
  assert.deepEqual(normalizeLocation({
    location: '  Portão de encontro  ',
    locationPlaceId: 'place-123'
  }), {
    location: 'Portão de encontro',
    location_place_id: 'place-123'
  })
})

test('preserves an existing place ID when a legacy client omits the field', () => {
  assert.deepEqual(normalizeLocation({ location: 'Local' }), { location: 'Local' })
})

test('rejects invalid location values and oversized place IDs', () => {
  assert.equal(normalizeLocation({ location: {}, locationPlaceId: '' }), null)
  assert.equal(normalizeLocation({ location: 'Local', locationPlaceId: 'p'.repeat(256) }), null)
})

test('requires a non-empty reference and rejects whitespace-only values', () => {
  assert.equal(normalizeLocation({ location: '' }), null)
  assert.equal(normalizeLocation({ location: '   ' }), null)
  assert.equal(normalizeLocation({}), null)
  assert.deepEqual(normalizeLocation({ location: 'Rua completa, 123' }), {
    location: 'Rua completa, 123'
  })
})
