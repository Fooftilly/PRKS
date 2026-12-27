/** What the server knows about the device of a session; null: not known. */
export interface SessionDevice {
  browser: string | null
  system: string | null
  trusted: boolean | null
}

export function sessionDevice(row: Record<string, unknown>): SessionDevice {
  const { browser, system, trusted } = row
  return {
    browser: typeof browser === 'string' ? browser : null,
    system: typeof system === 'string' ? system : null,
    trusted: typeof trusted === 'boolean' ? trusted : null,
  }
}
