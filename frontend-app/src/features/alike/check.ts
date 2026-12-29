import { onScopeDispose, shallowRef, type Ref } from 'vue'
import { findAlikeWorks, type AlikeProbe, type AlikeWork } from '../../api/works-alike'

/** The person has to pause this long before PRKS asks. */
const PAUSE_MS = 500

/** One title alone names too many works to compare. */
function askable(probe: AlikeProbe): boolean {
  return !!(probe.processing_item_id || probe.doi || probe.isbn || (probe.title && (probe.author || probe.year)))
}

export interface AlikeCheck {
  works: Readonly<Ref<readonly AlikeWork[]>>
  /** The form as it now is. The same values again ask nothing. */
  look: (probe: AlikeProbe) => void
  /** Another request of this form already found these. */
  show: (works: readonly AlikeWork[]) => void
  /** The form is gone or empty: forget the answer. */
  drop: () => void
}

/**
 * Asks, while a form is filled in, whether the Library has the file already.
 * This is a help only: offline, or after any other failure, it says nothing.
 */
export function useAlikeCheck(ask = findAlikeWorks): AlikeCheck {
  const works = shallowRef<readonly AlikeWork[]>([])
  let asked = ''
  let askedFile = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | null = null

  function cancel(): void {
    clearTimeout(timer)
    request?.abort()
    request = null
  }

  async function run(probe: AlikeProbe): Promise<void> {
    const own = new AbortController()
    request = own
    try {
      const found = await ask(probe, own.signal)
      if (request === own) works.value = found
    } catch {
      if (request === own) works.value = []
    }
  }

  function look(probe: AlikeProbe): void {
    const next = Object.fromEntries(Object.entries(probe).filter(([, value]) => value)) as AlikeProbe
    const key = JSON.stringify(next)
    if (key === asked) return
    asked = key
    cancel()
    // Matches of other values must not reach the new file. The same PDF still has its copies.
    const file = next.processing_item_id || ''
    works.value = file === askedFile ? works.value.filter(work => work.match === 'file') : []
    askedFile = file
    if (askable(next)) timer = setTimeout(() => void run(next), PAUSE_MS)
  }

  function drop(): void {
    cancel()
    asked = ''
    askedFile = ''
    works.value = []
  }

  onScopeDispose(cancel)
  return { works, look, show: (found) => { works.value = found }, drop }
}
