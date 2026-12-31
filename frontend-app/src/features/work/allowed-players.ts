import { ref } from 'vue'
import type { VideoProvider } from '../../domain/video-sites'

const STORAGE_KEY = 'prks.ui.allowedPlayers'

/** Choices that the browser did not store: they last for this page. */
const unstored = new Map<string, boolean>()

function stored(otherwise: readonly string[] = []): readonly string[] {
  try {
    const held: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(held) ? held.filter((one) => typeof one === 'string') : []
  } catch {
    return otherwise
  }
}

function permitted(otherwise?: readonly string[]): readonly string[] {
  return [...stored(otherwise).filter((one) => !unstored.has(one)), ...[...unstored].flatMap(([one, on]) => (on ? [one] : []))]
}

/** The sites whose player loads without Play, on this device: loading it tells the site who watches. */
const allowed = ref(stored())
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY || event.key === null) allowed.value = permitted()
})

export const playerAllowed = (provider: VideoProvider): boolean => allowed.value.includes(provider)

export function allowPlayer(provider: VideoProvider, on: boolean): void {
  unstored.delete(provider)
  unstored.set(provider, on)
  allowed.value = permitted(allowed.value)
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(allowed.value))
    unstored.clear()
  } catch {
    /* It stays in `unstored`. */
  }
}
