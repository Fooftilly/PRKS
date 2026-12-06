/** The header a keyed route reads its request key from. */
export const PRKS_REQUEST_KEY_HEADER = 'PRKS-Request-Key'

/**
 * A new version 4 UUID for a request that must not run twice. ``randomUUID``
 * needs a secure context, so a plain-HTTP LAN origin builds one from
 * ``getRandomValues``.
 */
export function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
