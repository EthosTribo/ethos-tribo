import assert from 'node:assert/strict'
import test from 'node:test'
import { isValidPersonPassword } from './person-password-utils.js'

test('accepts participant passwords with letters, numbers, and symbols', () => {
  assert.equal(isValidPersonPassword('Minha senha! 2026'), true)
  assert.equal(isValidPersonPassword('123456'), true)
})

test('rejects short, empty, whitespace-only, and bcrypt-overlong passwords', () => {
  assert.equal(isValidPersonPassword('12345'), false)
  assert.equal(isValidPersonPassword(''), false)
  assert.equal(isValidPersonPassword('      '), false)
  assert.equal(isValidPersonPassword('a'.repeat(73)), false)
  assert.equal(isValidPersonPassword(null), false)
})

test('does not alter password characters or treat Unicode as numeric input', () => {
  const password = '  Senha 🚀! '
  assert.equal(isValidPersonPassword(password), true)
  assert.equal(password, '  Senha 🚀! ')
})
