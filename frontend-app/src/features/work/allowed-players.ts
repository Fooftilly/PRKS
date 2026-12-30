import { ref } from 'vue'
import type { VideoProvider } from '../../domain/video-sites'

const STORAGE_KEY = 'prks.ui.allowedPlayers'

function stored(otherwise: readonly string[] = []): readonly string[] {
  try {
    const held: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(held) ? held.filter((one) => typeof one === 'string') : []
  } catch {
    return otherwise
  }
}

/** The sites whose player loads without Play, on this device: loading it tells the site who watches. */
const allowed = ref(stored())
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY || event.key === null) allowed.value = stored()
})

export const playerAllowed = (provider: VideoProvider): boolean => allowed.value.includes(provider)

export function allowPlayer(provider: VideoProvider, on: boolean): void {
  allowed.value = [...stored(allowed.value).filter((one) => one !== provider), ...(on ? [provider] : [])]
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(allowed.value))
  } catch {
    /* The choice then lasts for this page. */
  }
}
