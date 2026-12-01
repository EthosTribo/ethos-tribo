import assert from 'node:assert/strict'
import test from 'node:test'
import { LOCATION_REFERENCE_GUIDANCE } from './location-copy.js'

test('location guidance tells organizers to use the complete Google Maps address', () => {
  assert.equal(
    LOCATION_REFERENCE_GUIDANCE,
    'Ao adicionar a referência do local, utilize as informações do endereço completo fornecido no Google Maps.'
  )
})
