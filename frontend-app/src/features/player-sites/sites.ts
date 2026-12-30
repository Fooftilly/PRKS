import { onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { listPlayerSites, type PlayerSites } from '../../api/player-sites'

/** The Library's video sites as this page read them last; null before the first answer. */
const sites = shallowRef<PlayerSites | null>(null)
export const playerSites = readonly(sites)

let reading: Promise<void> | null = null

/** An answer to a change is newer than every read that started before it. */
export function takePlayerSites(next: PlayerSites): void {
  reading = null
  sites.value = next
}

export function readPlayerSites(): Promise<void> {
  if (reading) return reading
  const read: Promise<void> = listPlayerSites().then(
    (next) => { if (reading === read) takePlayerSites(next) },
    (error: unknown) => {
      if (reading === read) reading = null
      throw error
    },
  )
  reading = read
  return read
}

/** After a change whose answer has no list: a read that started before it is not taken. */
export function readChangedPlayerSites(): Promise<void> {
  reading = null
  return readPlayerSites()
}

const READ_AGAIN_MS = 60_000

/** The sites, read again when a file opens, when the person comes back and each minute: another tab or person can change them. */
export function usePlayerSites(wanted: () => boolean = () => true): typeof playerSites {
  const read = () => {
    if (wanted()) void readPlayerSites().catch(() => {})
  }
  watch(wanted, read, { immediate: true })
  window.addEventListener('focus', read)
  const timer = setInterval(() => { if (!document.hidden) read() }, READ_AGAIN_MS)
  onScopeDispose(() => {
    window.removeEventListener('focus', read)
    clearInterval(timer)
  })
  return playerSites
}
