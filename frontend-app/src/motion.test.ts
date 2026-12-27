import { beforeEach, describe, expect, it, vi } from 'vitest'

const root = document.documentElement
let system: { matches: boolean, change?: (event: { matches: boolean }) => void }

async function load(stored: string | null, reduced: boolean) {
  vi.resetModules()
  root.removeAttribute('data-prks-animations')
  if (stored === null) localStorage.removeItem('prks-animations')
  else localStorage.setItem('prks-animations', stored)
  system = { matches: reduced }
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return system.matches },
    addEventListener: (_: string, fn: NonNullable<typeof system.change>) => { system.change = fn },
  }))
  return import('./motion')
}

beforeEach(() => { vi.unstubAllGlobals() })

describe('the Animations setting', () => {
  it('follows the system, also when the system changes', async () => {
    const motion = await load(null, false)
    expect(motion.animationsReduced.value).toBe(false)
    system.change!({ matches: true })
    expect(motion.animationsReduced.value).toBe(true)
    expect(root.hasAttribute('data-prks-animations')).toBe(false)
  })

  it.each([['on', true, false], ['reduced', false, true]] as const)('%s wins over the system', async (choice, reduced, expected) => {
    const motion = await load(choice, reduced)
    expect(motion.animationsReduced.value).toBe(expected)
    expect(root.getAttribute('data-prks-animations')).toBe(choice)
    motion.chooseAnimations('system')
    expect(root.hasAttribute('data-prks-animations')).toBe(false)
    expect(motion.animationsReduced.value).toBe(reduced)
  })

  it('takes the choice of another tab, and no unknown value', async () => {
    const motion = await load('fast', false)
    expect(motion.animationChoice.value).toBe('system')
    window.dispatchEvent(new StorageEvent('storage', { key: 'prks-animations', newValue: 'reduced' }))
    expect(motion.animationChoice.value).toBe('reduced')
    expect(root.getAttribute('data-prks-animations')).toBe('reduced')
  })
})
