export function isValidPersonPassword(value) {
  return typeof value === 'string'
    && Array.from(value).length >= 6
    && new TextEncoder().encode(value).length <= 72
    && value.trim().length > 0
}
