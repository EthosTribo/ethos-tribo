import assert from 'node:assert/strict'
import test from 'node:test'
import { eventDisplayName } from './person-name-utils.js'

test('shows only first and last names in event rosters', () => {
  assert.equal(eventDisplayName('  Ana   Maria de Souza  '), 'Ana Souza')
  assert.equal(eventDisplayName('João Silva'), 'João Silva')
  assert.equal(eventDisplayName('Madonna'), 'Madonna')
  assert.equal(eventDisplayName('   '), '')
})
