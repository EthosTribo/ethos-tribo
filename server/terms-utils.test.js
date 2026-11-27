import assert from 'node:assert/strict'
import test from 'node:test'
import { hasRequiredTermsConsent } from './terms-utils.js'

test('requires explicit acceptance of both consent checkboxes', () => {
  assert.equal(hasRequiredTermsConsent({ termsAccepted: true, imageAuthorization: true }), true)
  assert.equal(hasRequiredTermsConsent({ termsAccepted: true, imageAuthorization: false }), false)
  assert.equal(hasRequiredTermsConsent({ termsAccepted: false, imageAuthorization: true }), false)
  assert.equal(hasRequiredTermsConsent({ termsAccepted: 'on', imageAuthorization: 'on' }), false)
  assert.equal(hasRequiredTermsConsent({}), false)
})
