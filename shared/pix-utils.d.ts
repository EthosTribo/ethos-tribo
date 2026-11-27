export function crc16CcittFalse(value: string): string
export function createPixPayload(options: {
  key: string
  amountCents: number
  recipientName: string
  recipientCity: string
}): string
export function isValidPixCrc(payload: string): boolean
