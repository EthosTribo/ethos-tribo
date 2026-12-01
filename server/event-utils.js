export function normalizeModality(value) {
  const normalized = String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  const slug = normalized.replace(/[\s-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!slug) return null
  const name = slug.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')
  return { name, slug }
}

export function isValidModalityName(value) {
  const name = String(value ?? '').trim()
  const ascii = name.normalize('NFD').replace(/\p{Diacritic}/gu, '')
  return name.length >= 2 && name.length <= 80 && /^[a-zA-Z0-9\s-]+$/.test(ascii)
}

export function modalityDistance(left, right) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1]
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current.push(Math.min(
        current[rightIndex] + 1,
        previous[rightIndex + 1] + 1,
        previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1)
      ))
    }
    previous.splice(0, previous.length, ...current)
  }
  return previous[right.length]
}

export function withCounts(occurrence, registrations, personId = null, reservations = [], proofs = []) {
  const currentRegistrations = registrations.filter(registration => registration.occurrence_id === occurrence.id)
  const registrationIds = new Set(currentRegistrations.map(registration => registration.id))
  const own = currentRegistrations.find(registration => registration.person_id === personId)
  const confirmedCount = currentRegistrations.filter(registration => registration.situation === 'confirmed').length
  const activeReservations = reservations.filter(reservation =>
    reservation.occurrence_id === occurrence.id && new Date(reservation.expires_at).getTime() > Date.now()
  )
  const reservedCount = activeReservations.length
  const unlinkedReservations = activeReservations.filter(reservation => !reservation.registration_id).length
  const waitingRegistrations = currentRegistrations.filter(registration => registration.situation === 'waitlist')
  const offeredCount = waitingRegistrations.filter(registration => registration.waitlist_offered_at).length
  const ownReservation = activeReservations.find(reservation => reservation.person_id === personId)
  return {
    ...occurrence,
    confirmed_count: confirmedCount,
    waiting_count: waitingRegistrations.length,
    offered_count: offeredCount,
    has_waitlist: waitingRegistrations.length > 0,
    paid_count: currentRegistrations.filter(registration => registration.situation === 'confirmed' && registration.payment === 'paid').length,
    awaiting_payment_count: proofs.filter(proof => registrationIds.has(proof.registration_id) && proof.status === 'pending').length,
    reserved_count: reservedCount,
    available_count: Number.isInteger(occurrence.seats)
      ? Math.max(0, occurrence.seats - confirmedCount - unlinkedReservations - offeredCount)
      : undefined,
    my_situation: own?.situation,
    my_wait_position: own?.wait_position,
    my_waitlist_offered: Boolean(own?.waitlist_offered_at),
    my_payment: own?.payment,
    my_reservation_expires_at: ownReservation?.expires_at,
    notice_seen: own?.notice_seen,
    closedForJoin: new Date(occurrence.starts_at).getTime() - Date.now() <= occurrence.cutoff_hours * 3600000
  }
}
