/** The header a keyed route reads its request key from. */
export const PRKS_REQUEST_KEY_HEADER = 'PRKS-Request-Key'

/** A new version 4 UUID, such as the key of a request that must not run twice. */
export const newRequestId = (): string => crypto.randomUUID()
