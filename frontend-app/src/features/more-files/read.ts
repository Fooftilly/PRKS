import { onBeforeUnmount, ref, shallowRef, watch, type ShallowRef } from 'vue'
import type { MoreFile } from '../../api/more-files'
import { requestFailureText } from '../../api/failure-text'
import { prksApiDownload } from '../../api/http'
import { useConnected } from '../../components/use-connected'
import { t, type LiveText } from '../../i18n'
import { formatByteSize } from '../create-forms/new-file/byte-size'

/** The content of a small file for the page that shows it: read once, and again when the connection is back. */
export function useFileContent<T>(file: MoreFile, most: number, make: (bytes: Uint8Array) => T): {
  content: ShallowRef<T | null>
  failure: ShallowRef<LiveText | null>
  tooLarge: boolean
  read: () => Promise<void>
} {
  const content = shallowRef<T | null>(null)
  const failure = shallowRef<LiveText | null>(null)
  const reading = ref(false)
  const tooLarge = file.byte_size > most
  if (tooLarge) failure.value = () => t('moreFiles.tooLarge', { size: formatByteSize(most) })
  const end = new AbortController()
  const connected = useConnected()

  async function read(): Promise<void> {
    if (tooLarge || reading.value) return
    reading.value = true
    failure.value = null
    try {
      const { pathname, searchParams } = new URL(file.url, location.origin)
      const { blob } = await prksApiDownload(pathname, { query: Object.fromEntries(searchParams), signal: end.signal })
      content.value = make(new Uint8Array(await blob.arrayBuffer()))
    } catch (error) {
      if (!end.signal.aborted) failure.value = requestFailureText(error, () => t('moreFiles.notRead'))
    } finally {
      reading.value = false
    }
  }
  void read()
  watch(connected, (now) => { if (now && failure.value) void read() })
  onBeforeUnmount(() => end.abort())
  return { content, failure, tooLarge, read }
}
