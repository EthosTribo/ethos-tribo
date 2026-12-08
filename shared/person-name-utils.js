export function eventDisplayName(value) {
  const parts = String(value ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length <= 2) return parts.join(' ')
  return `${parts[0]} ${parts[parts.length - 1]}`
}

export function hasFirstAndLastName(value) {
  const parts = String(value ?? '').trim().split(/\s+/).filter(Boolean)
  return parts.length >= 2
    && /\p{L}/u.test(parts[0])
    && /\p{L}/u.test(parts[parts.length - 1])
}
