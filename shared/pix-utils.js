const byteLength = value => new TextEncoder().encode(value).length

function field(id, value) {
  const text = String(value)
  const length = byteLength(text)
  if (length > 99) throw new RangeError(`Campo Pix ${id} excede 99 bytes.`)
  return `${id}${String(length).padStart(2, '0')}${text}`
}

export function crc16CcittFalse(value) {
  let crc = 0xffff
  for (const byte of new TextEncoder().encode(value)) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1
      crc &= 0xffff
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}

export function createPixPayload({ key, amountCents, recipientName, recipientCity }) {
  const cleanKey = String(key ?? '').trim()
  const name = String(recipientName ?? '').trim()
  const city = String(recipientCity ?? '').trim()
  if (!cleanKey || byteLength(cleanKey) > 77) throw new RangeError('Informe uma chave Pix válida.')
  if (!Number.isSafeInteger(amountCents) || amountCents < 1) throw new RangeError('O valor do Pix precisa ser maior que zero.')
  if (byteLength(name) < 1 || byteLength(name) > 25) throw new RangeError('O nome do recebedor deve ter até 25 bytes.')
  if (byteLength(city) < 1 || byteLength(city) > 15) throw new RangeError('A cidade deve ter até 15 bytes.')

  const amount = `${(amountCents / 100).toFixed(2)}`
  const merchantAccount = field('00', 'BR.GOV.BCB.PIX') + field('01', cleanKey)
  const additionalData = field('05', '***')
  const body = [
    field('00', '01'),
    field('01', '11'),
    field('26', merchantAccount),
    field('52', '0000'),
    field('53', '986'),
    field('54', amount),
    field('58', 'BR'),
    field('59', name),
    field('60', city),
    field('62', additionalData),
    '6304'
  ].join('')
  return `${body}${crc16CcittFalse(body)}`
}

export function isValidPixCrc(payload) {
  const match = /6304([0-9A-F]{4})$/.exec(payload)
  return Boolean(match && crc16CcittFalse(payload.slice(0, -4)) === match[1])
}
