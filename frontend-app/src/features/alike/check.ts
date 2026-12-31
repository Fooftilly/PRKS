import { onScopeDispose, shallowRef, type Ref } from 'vue'
import { findAlikeWorks, type AlikeProbe, type AlikeWork } from '../../api/works-alike'

/** The person has to pause this long before PRKS asks. */
const PAUSE_MS = 500

/** One title alone names too many works to compare. */
function askable(probe: AlikeProbe): boolean {
  return !!(probe.processing_item_id || probe.video_url || probe.doi || probe.isbn || (probe.title && (probe.author || probe.year)))
}

function online(): boolean {
  const state = window.prksOfflineRuntimeState?.()
  return state === undefined || state === 'online'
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
 * This is a help only: after a failure it says nothing. Offline it does not ask;
 * the values of the form are checked when the connection returns.
 */
export function useAlikeCheck(ask = findAlikeWorks): AlikeCheck {
  const works = shallowRef<readonly AlikeWork[]>([])
  let asked = ''
  let askedFile = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | null = null
  /** The values that wait for a connection. */
  let held: AlikeProbe | null = null

  function cancel(): void {
    clearTimeout(timer)
    held = null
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
      if (request !== own) return
      works.value = []
      // The lost connection can show here before the page knows of it.
      held = probe
    }
  }

  function schedule(probe: AlikeProbe): void {
    if (!askable(probe)) return
    if (online()) timer = setTimeout(() => void run(probe), PAUSE_MS)
    else held = probe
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
    schedule(next)
  }

  function drop(): void {
    cancel()
    asked = ''
    askedFile = ''
    works.value = []
  }

  const unsubscribe = window.prksOfflineRuntimeSubscribe?.(() => {
    if (!held || !online()) return
    const probe = held
    cancel()
    schedule(probe)
  })
  onScopeDispose(() => {
    unsubscribe?.()
    cancel()
  })
  return { works, look, show: (found) => { works.value = found }, drop }
}
