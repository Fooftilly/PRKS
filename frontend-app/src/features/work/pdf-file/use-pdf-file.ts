import { computed, onBeforeUnmount, onMounted, ref, shallowRef, type Ref } from 'vue'
import { getLibraryRole, type LibraryRole } from '../../../api/account'
import { workPdfFailure } from '../../../api/work-pdf'
import { useConnected } from '../../../components/use-connected'
import type { LiveText } from '../../../i18n'
import { t } from '../../../i18n'

const NO_TEXT: LiveText = () => ''

/**
 * One change of a Work's file at a time, from the state in its reading area.
 * `root` finds the pane, which shows the Work again after the change.
 */
export function usePdfFile(workId: () => string, root: Ref<HTMLElement | null>) {
  const connected = useConnected()
  const role = ref<LibraryRole | null>(null)
  const working = ref('')
  const failure = shallowRef<LiveText>(NO_TEXT)
  let mounted = true
  onBeforeUnmount(() => { mounted = false })
  onMounted(async () => {
    // Without an answer the actions stay, and the server decides.
    const answer = await getLibraryRole().catch(() => null)
    if (mounted) role.value = answer
  })

  /** Why the file cannot be changed here, or ''. */
  const blocked = computed(() => {
    if (role.value === 'reader') return t('work.pdfFile.reader')
    return connected.value ? '' : t('work.pdfFile.offline')
  })

  function reload(): void {
    const pane = window.prksContextFromElement?.(root.value)
    const hash = pane?.lastResolvedRoute?.canonicalHash
    if (pane && hash) window.prksNavigate?.(hash, { replace: true, tabId: pane.tabId })
  }

  /** `name` says which action runs. Answers whether the change was made and the state still shows. */
  async function change(name: string, make: () => Promise<unknown>): Promise<boolean> {
    if (working.value || blocked.value) return false
    working.value = name
    failure.value = NO_TEXT
    try {
      await make()
    } catch (error) {
      failure.value = workPdfFailure(error)
      return false
    } finally {
      working.value = ''
    }
    window.prksOfflineMarkEntityChanged?.('work', workId(), { refill: true })
    window.prksMarkWorksBrowseChanged?.()
    window.prksMarkRecentlyAddedChanged?.()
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
