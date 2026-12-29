import { shallowRef, type ShallowRef } from 'vue'

interface KeyboardWithLayout {
  getLayoutMap(): Promise<ReadonlyMap<string, string>>
}

/** The signs of the bracket keys on the user's keyboard. `known` is false where the browser cannot tell them. */
export interface BracketSigns {
  left: string
  right: string
  known: boolean
}

export function useBracketSigns(): ShallowRef<BracketSigns> {
  const signs = shallowRef<BracketSigns>({ left: '[', right: ']', known: false })
  const { keyboard } = navigator as Navigator & { keyboard?: Partial<KeyboardWithLayout> | null }
  void keyboard?.getLayoutMap?.().then((layout) => {
    const left = layout.get('BracketLeft')
    const right = layout.get('BracketRight')
    if (left && right) signs.value = { left: left.toLocaleUpperCase(), right: right.toLocaleUpperCase(), known: true }
  }).catch(() => undefined)
  return signs
}
