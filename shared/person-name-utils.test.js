import assert from 'node:assert/strict'
import test from 'node:test'
import { eventDisplayName, hasFirstAndLastName } from './person-name-utils.js'

test('shows only first and last names in event rosters', () => {
  assert.equal(eventDisplayName('  Ana   Maria de Souza  '), 'Ana Souza')
  assert.equal(eventDisplayName('João Silva'), 'João Silva')
  assert.equal(eventDisplayName('Madonna'), 'Madonna')
  assert.equal(eventDisplayName('   '), '')
})

test('requires a first and last name while tolerating extra whitespace and accented names', () => {
  assert.equal(hasFirstAndLastName('Ana Souza'), true)
  assert.equal(hasFirstAndLastName('  João   da Silva  '), true)
  assert.equal(hasFirstAndLastName('Madonna'), false)
  assert.equal(hasFirstAndLastName('João 123'), false)
  assert.equal(hasFirstAndLastName('   '), false)
})
