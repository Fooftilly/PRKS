import { ref } from 'vue'

const STORAGE_KEY = 'prks.ui.allowedPlayers'

function stored(otherwise: readonly string[] = []): readonly string[] {
  try {
    const held: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(held) ? held.filter((one) => typeof one === 'string') : []
  } catch {
    return otherwise
  }
}

/** Stands for every site. */
const EVERY = '*'

/** The sites whose player loads without Play, on this device: loading it tells the site who watches. */
const allowed = ref(stored())
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY || event.key === null) allowed.value = stored()
})

function keep(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(allowed.value))
  } catch {
    /* The choice then lasts for this page. */
  }
}

/** Whether every player loads without Play on this device. */
export const everyPlayerAllowed = (): boolean => allowed.value.includes(EVERY)
/** `site` is a `provider`, or the id of an added site. */
export const playerAllowed = (site: string): boolean => everyPlayerAllowed() || allowed.value.includes(site)

export function allowPlayer(site: string, on: boolean): void {
  allowed.value = [...stored(allowed.value).filter((one) => one !== site), ...(on ? [site] : [])]
  keep()
}

/** Load every player at once, or ask for Play again, also where one site was allowed. */
export function allowEveryPlayer(on: boolean): void {
  allowed.value = on ? [EVERY] : []
  keep()
}
