function text(value, maxLength) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length <= maxLength ? normalized : null
}

export function normalizeLocation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const location = text(input.location, 200)
  const includesPlaceId = Object.hasOwn(input, 'locationPlaceId')
  const placeId = includesPlaceId ? text(input.locationPlaceId, 255) : ''
  if (location === null || !location || placeId === null) return null
  return {
    location,
    ...(includesPlaceId ? { location_place_id: placeId } : {})
  }
}
