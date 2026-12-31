import { computed, onBeforeUnmount, ref, shallowRef, type Ref } from 'vue'
import { noteFinalPrksTransportFailure } from '../../../api/http'
import { readWorkPdf, workPdfFailure, workPdfIsAnother, workPdfRefused } from '../../../api/work-pdf'
import { useConnected } from '../../../components/use-connected'
import type { LiveText } from '../../../i18n'
import { t } from '../../../i18n'
import { readOnly } from '../../library-role/role'
import { managedPdfChanged } from '../managed-pdf-changed'

const NO_TEXT: LiveText = () => ''

/**
 * One change of a Work's file at a time, from the state in its reading area.
 * `root` finds the pane, which shows the Work again after the change.
 * `present` is the content URL of the file the state is about, or ''.
 */
export function usePdfFile(workId: () => string, root: Ref<HTMLElement | null>, present: () => string) {
  const connected = useConnected()
  const working = ref('')
  const failure = shallowRef<LiveText>(NO_TEXT)
  let mounted = true
  onBeforeUnmount(() => { mounted = false })

  /** Why the file cannot be changed here, or ''. */
  const blocked = computed(() => {
    if (readOnly.value) return t('work.pdfFile.reader')
    return connected.value ? '' : t('work.pdfFile.offline')
  })

  function reload(): void {
    const pane = window.prksContextFromElement?.(root.value)
    const hash = pane?.lastResolvedRoute?.canonicalHash
    if (pane && hash) window.prksNavigate?.(hash, { replace: true, tabId: pane.tabId })
  }

  /** After a change without a usable answer: the file that PRKS holds now says whether it was made. */
  async function afterNoAnswer(id: string, before: string, error: unknown): Promise<void> {
    let now: string
    try {
      now = await readWorkPdf(id)
    } catch {
      failure.value = () => t('work.pdfFile.maybeStored')
      return
    }
    if (now === before) {
      failure.value = workPdfFailure(error)
      return
    }
    managedPdfChanged(id)
    if (mounted) reload()
  }

  /** `name` says which action runs. Answers whether PRKS confirmed the change and the state still shows. */
  async function change(name: string, make: () => Promise<unknown>): Promise<boolean> {
    if (working.value || blocked.value) return false
    const id = workId()
    const before = present()
    working.value = name
    failure.value = NO_TEXT
    // A Work made a moment ago is on this device only until PRKS has stored it.
    if (await window.prksWaitForWorkOnServer?.(id) === false) {
      working.value = ''
      failure.value = () => t('work.pdfFile.notStoredYet')
      return false
    }
    try {
      await make()
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      if (workPdfRefused(error)) {
        failure.value = workPdfFailure(error)
        if (workPdfIsAnother(error)) managedPdfChanged(id)
      } else {
        await afterNoAnswer(id, before, error)
      }
      return false
    } finally {
      working.value = ''
    }
    managedPdfChanged(id)
    return mounted
  }

  return { blocked, working, failure, change, reload }
}

/** The PDF of a file picker or a drop, or null. The picker is free for the same file again. */
export function pickedFile(event: Event): File | null {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  input.value = ''
  return file
}
