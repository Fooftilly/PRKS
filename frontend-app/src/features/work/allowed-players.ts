import { ref } from 'vue'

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

/** Stands for every site. */
const EVERY = '*'

/** The sites whose player loads without Play, on this device: loading it tells the site who watches. */
const allowed = ref(stored())
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY || event.key === null) allowed.value = permitted()
})

/** Takes the choices in `unstored`, which stay there when the browser does not keep them. */
function keep(): void {
  allowed.value = permitted(allowed.value)
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(allowed.value))
    unstored.clear()
  } catch {
    /* It stays in `unstored`. */
  }
}

/** Whether every player loads without Play on this device. */
export const everyPlayerAllowed = (): boolean => allowed.value.includes(EVERY)
/** `site` is the `site` of a `WorkPlayer`. */
export const playerAllowed = (site: string): boolean => everyPlayerAllowed() || allowed.value.includes(site)

export function allowPlayer(site: string, on: boolean): void {
  unstored.delete(site)
  unstored.set(site, on)
  keep()
}

/** Load every player at once, or ask for Play again, also where one site was allowed. */
export function allowEveryPlayer(on: boolean): void {
  for (const site of permitted(allowed.value)) unstored.set(site, false)
  unstored.set(EVERY, on)
  keep()
}
