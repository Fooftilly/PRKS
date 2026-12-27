import { computed, ref } from 'vue'

export type AnimationChoice = 'system' | 'on' | 'reduced'

/** Kept on the device, as the theme is. The style sheet reads the attribute. */
const KEY = 'prks-animations'
const ATTRIBUTE = 'data-prks-animations'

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

window.addEventListener('storage', (event) => {
  if (event.key === KEY) apply(parse(event.newValue))
})
apply(choice.value)
