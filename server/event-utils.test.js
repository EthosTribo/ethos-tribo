import assert from 'node:assert/strict'
import test from 'node:test'
import { isValidModalityName, modalityDistance, normalizeModality, withCounts } from './event-utils.js'

test('counts and payment status only include registrations for the occurrence', () => {
  const registrations = [
    { occurrence_id: 'court', person_id: 'person-1', situation: 'confirmed', payment: 'paid' }
  ]

  const beach = withCounts({
    id: 'beach',
    starts_at: new Date(Date.now() + 86400000).toISOString(),
    cutoff_hours: 5
  }, registrations, 'person-1')

  assert.equal(beach.confirmed_count, 0)
  assert.equal(beach.waiting_count, 0)
  assert.equal(beach.paid_count, 0)
  assert.equal(beach.reserved_count, 0)
  assert.equal(beach.awaiting_payment_count, 0)
  assert.equal(beach.available_count, undefined)
  assert.equal(beach.my_situation, undefined)
  assert.equal(beach.my_payment, undefined)
})

test('counts paid reservations and pending proofs against only their occurrence', () => {
  const registrations = [
    { id: 'registration-1', occurrence_id: 'court', person_id: 'person-1', situation: 'confirmed', payment: 'pending' },
    { id: 'registration-2', occurrence_id: 'court', person_id: 'person-2', situation: 'confirmed', payment: 'paid' }
  ]
  const court = withCounts({
    id: 'court',
    seats: 3,
    starts_at: new Date(Date.now() + 86400000).toISOString(),
    cutoff_hours: 5
  }, registrations, null, [
    { occurrence_id: 'court', expires_at: new Date(Date.now() + 60000).toISOString() },
    { occurrence_id: 'court', expires_at: new Date(Date.now() - 60000).toISOString() }
  ], [
    { registration_id: 'registration-1', status: 'pending' }
  ])
  assert.equal(court.confirmed_count, 2)
  assert.equal(court.paid_count, 1)
  assert.equal(court.reserved_count, 1)
  assert.equal(court.awaiting_payment_count, 1)
  assert.equal(court.available_count, 0)
})

test('offers vacancies to the queue before showing them as available', () => {
  const registrations = [
    { id: 'confirmed', occurrence_id: 'court', person_id: 'person-1', situation: 'confirmed', payment: 'paid' },
    { id: 'offered', occurrence_id: 'court', person_id: 'person-2', situation: 'waitlist', wait_position: 1, waitlist_offered_at: new Date().toISOString() },
    { id: 'waiting', occurrence_id: 'court', person_id: 'person-3', situation: 'waitlist', wait_position: 2 }
  ]
  const court = withCounts({
    id: 'court', seats: 2,
    starts_at: new Date(Date.now() + 86400000).toISOString(),
    cutoff_hours: 5
  }, registrations, 'person-2', [])

  assert.equal(court.confirmed_count, 1)
  assert.equal(court.waiting_count, 2)
  assert.equal(court.offered_count, 1)
  assert.equal(court.has_waitlist, true)
  assert.equal(court.available_count, 0)
  assert.equal(court.my_waitlist_offered, true)
})

test('does not count a linked waitlist reservation twice against capacity', () => {
  const registrations = [
    { id: 'confirmed', occurrence_id: 'court', person_id: 'person-1', situation: 'confirmed', payment: 'pending' }
  ]
  const court = withCounts({
    id: 'court', seats: 2,
    starts_at: new Date(Date.now() + 86400000).toISOString(),
    cutoff_hours: 5
  }, registrations, 'person-1', [{
    occurrence_id: 'court', person_id: 'person-1', registration_id: 'confirmed',
    expires_at: new Date(Date.now() + 60000).toISOString()
  }])

  assert.equal(court.confirmed_count, 1)
  assert.equal(court.reserved_count, 1)
  assert.equal(court.available_count, 1)
  assert.equal(court.my_reservation_expires_at !== undefined, true)
})

test('modality normalization folds case, accents, punctuation, and spacing', () => {
  const variants = [' Vôlei ', 'Volei', 'vôlei', 'Võlei']
    .map(normalizeModality)

  assert.deepEqual(variants.map(modality => modality.slug), ['volei', 'volei', 'volei', 'volei'])
  assert.deepEqual(variants.map(modality => modality.name), ['Volei', 'Volei', 'Volei', 'Volei'])
  assert.deepEqual(normalizeModality('  Jiu---Jitsu!!  '), { name: 'Jiu Jitsu', slug: 'jiu-jitsu' })
  assert.equal(normalizeModality('!!!'), null)
})

test('similarity helper recognizes short spelling mistakes', () => {
  assert.ok(modalityDistance('ciclismo', 'ciclsimo') <= 2)
  assert.ok(modalityDistance('ciclismo', 'volei') > 2)
})

test('modality names accept letters and hyphens but reject unexpected symbols', () => {
  assert.equal(isValidModalityName('Vôlei de areia'), true)
  assert.equal(isValidModalityName('Xadrez 3x3'), true)
  assert.equal(isValidModalityName('Vôlei!'), false)
  assert.equal(isValidModalityName('A'), false)
})
