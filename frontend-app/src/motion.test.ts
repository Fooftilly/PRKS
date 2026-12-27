import { beforeEach, describe, expect, it, vi } from 'vitest'

const root = document.documentElement
const STOP = 'prks-animations-stop-button'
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

  it.each([null, 'shown', 'nonsense'])('keeps the Stop button when the stored value is %s', async (value) => {
    if (value === null) localStorage.removeItem(STOP)
    else localStorage.setItem(STOP, value)
    vi.stubGlobal('prksBrowserScope', { current: () => 'scope', signedOut: () => false })
    const motion = await load(null, false)
    expect(motion.stopButtonShown.value).toBe(true)
  })

  it('keeps the Stop button when storage cannot be read', async () => {
    vi.stubGlobal('prksBrowserScope', { current: () => 'scope', signedOut: () => false })
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    const motion = await load(null, false)
    read.mockRestore()
    expect(motion.stopButtonShown.value).toBe(true)
  })

  it('hides the Stop button in every tab, apart from the choice of animations', async () => {
    localStorage.removeItem(STOP)
    vi.stubGlobal('prksBrowserScope', { current: () => 'scope', signedOut: () => false })
    const motion = await load('reduced', false)
    motion.chooseStopButton(false)
    expect(motion.stopButtonShown.value).toBe(false)
    expect(motion.animationChoice.value).toBe('reduced')
    motion.chooseAnimations('on')
    expect(motion.stopButtonShown.value).toBe(false)
    window.dispatchEvent(new StorageEvent('storage', { key: STOP, newValue: 'shown' }))
    expect(motion.stopButtonShown.value).toBe(true)
    window.dispatchEvent(new StorageEvent('storage', { key: STOP, newValue: 'hidden' }))
    expect(motion.stopButtonShown.value).toBe(false)
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    expect(motion.stopButtonShown.value).toBe(true)
  })

  it('shows the Stop button again on an open page when the session or the account ends', async () => {
    localStorage.setItem(STOP, 'hidden')
    let key: string | null = 'scope'
    let ended = false
    let tell = () => {}
    vi.stubGlobal('prksBrowserScope', { current: () => key, signedOut: () => ended, subscribe: (fn: () => void) => { tell = fn } })
    const motion = await load(null, false)
    expect(motion.stopButtonShown.value).toBe(false)
    ended = true
    tell()
    expect(motion.stopButtonShown.value).toBe(true)
    ended = false
    tell()
    expect(motion.stopButtonShown.value).toBe(false)
    key = null
    tell()
    expect(motion.stopButtonShown.value).toBe(true)
  })
})
