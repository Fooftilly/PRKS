import { computed, ref, watch } from 'vue'

export type AnimationChoice = 'system' | 'on' | 'reduced'

/** Kept on the device, as the theme is. The style sheet reads the attribute. */
const KEY = 'prks-animations'
const ATTRIBUTE = 'data-prks-animations'
const STOP_KEY = 'prks-animations-stop-button'

function parse(value: string | null): AnimationChoice {
  return value === 'on' || value === 'reduced' ? value : 'system'
}

function stored(): AnimationChoice {
  try {
    return parse(localStorage.getItem(KEY))
  } catch {
    return 'system'
  }
}

const choice = ref<AnimationChoice>(stored())
const system = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
const systemReduced = ref(system?.matches === true)
system?.addEventListener?.('change', (event) => { systemReduced.value = event.matches })

export const animationChoice = computed(() => choice.value)
export const animationsReduced = computed(() => choice.value === 'reduced' || (choice.value === 'system' && systemReduced.value))

/** Movement of a component that comes into the page. A choice to stop animations ends it at once. Call it in a hook of the component. */
export function playEntrance(start: () => Animation[]): void {
  if (animationsReduced.value) return
  const moving = start()
  const stop = watch(animationsReduced, () => {
    for (const one of moving) one.finish()
    stop()
  }, { flush: 'sync' })
}

function apply(next: AnimationChoice): void {
  choice.value = next
  if (next === 'system') document.documentElement.removeAttribute(ATTRIBUTE)
  else document.documentElement.setAttribute(ATTRIBUTE, next)
}

export function chooseAnimations(next: AnimationChoice): void {
  try {
    localStorage.setItem(KEY, next)
  } catch {
    // The choice then holds until the page closes.
  }
  apply(next)
}

function storedStopButton(): boolean {
  try {
    return localStorage.getItem(STOP_KEY) !== 'hidden'
  } catch {
    return true
  }
}

const stopButton = ref(storedStopButton())
/** The switch in Settings, whatever the page shows. */
export const stopButtonChosen = computed(() => stopButton.value)

export function chooseStopButton(shown: boolean): void {
  try {
    localStorage.setItem(STOP_KEY, shown ? 'shown' : 'hidden')
  } catch {
    // The choice then holds until the page closes.
  }
  stopButton.value = shown
}

const scopeEvents = ref(0)
window.prksBrowserScope?.subscribe?.(() => { scopeEvents.value += 1 })

/**
 * Whether a moving picture has its "Stop animations" button. A page without a
 * signed-in account always has it: Settings, the other way to stop, is not there.
 */
export const stopButtonShown = computed(() => {
  void scopeEvents.value
  const scope = window.prksBrowserScope
  return stopButton.value || !scope?.current?.() || scope.signedOut?.() !== false
})

window.addEventListener('storage', (event) => {
  // `key` is null when the other tab cleared the whole storage.
  if (event.key === KEY || event.key === null) apply(parse(event.newValue))
  if (event.key === STOP_KEY || event.key === null) stopButton.value = event.newValue !== 'hidden'
})
apply(choice.value)
