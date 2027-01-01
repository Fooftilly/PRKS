import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { uploadInParts, type PartsWatch } from '../../api/file-uploads'
import { uploadProcessingItem } from '../../api/processing-items'
import { processingItemRow } from '../../api/processing-items.fixtures'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import LargeUploadRow from './LargeUploadRow.vue'
import { largeUploads, secondsLeft, stopLarge, type LargeUpload } from './large-uploads'

vi.mock('../../api/file-uploads', async (original) => ({ ...await original<typeof import('../../api/file-uploads')>(), uploadInParts: vi.fn() }))

enableAutoUnmount(afterEach)

const MB = 1024 ** 2
const GB = 1024 ** 3
function largeFile(name = 'Interview.wav'): File {
  const file = new File(['x'], name, { type: 'audio/wav' })
  Object.defineProperty(file, 'size', { value: 100 * MB })
  return file
}

function uploading(over: Partial<LargeUpload> = {}): LargeUpload {
  return { file: largeFile(), key: 'k', sent: 25 * MB, waiting: false, finishing: false, after: { free: 50 * GB, low: false }, from: null, stop: vi.fn(), ...over }
}

describe('Large uploads', () => {
  it('goes up in parts, is listed while it runs, and holds the page', async () => {
    let watch: PartsWatch | null = null
    let finish: (answer: unknown) => void = () => {}
    vi.mocked(uploadInParts).mockImplementation((_file, options) => {
      watch = options.watch
      return new Promise((resolve, reject) => {
        finish = resolve
        options.signal.addEventListener('abort', () => { reject(options.signal.reason as Error) })
      })
    })
    const file = largeFile()
    const sent = uploadProcessingItem(file, 'k-1')
    watch!.room({ free_bytes: 5 * GB, total_bytes: 100 * GB, part_bytes: 4, limits: { pdf: 1, sound: 1, video: 1, picture: 1, ebook: 1, text: 1, file: 1 } }, 100 * MB)
    watch!.sent(50 * MB)
    expect(largeUploads).toHaveLength(1)
    expect(largeUploads[0]).toMatchObject({ sent: 50 * MB, after: { free: 5 * GB - 100 * MB, low: true } })
    expect(pageLeaveGuard().held()).toContain('large-upload')
    finish({ item: processingItemRow(), created: true, duplicates: { items: [], works: [], more_items: false, more_works: false } })
    await expect(sent).resolves.toMatchObject({ created: true })
    expect(largeUploads).toHaveLength(0)
    expect(pageLeaveGuard().held()).not.toContain('large-upload')

    const stopped = expect(uploadProcessingItem(file, 'k-2')).rejects.toMatchObject({ name: 'AbortError' })
    stopLarge('k-2')
    await stopped
    expect(largeUploads).toHaveLength(0)
  })

  it('tells how much is there, and stops on request', async () => {
    const upload = uploading()
    const view = mount(LargeUploadRow, { props: { upload } })
    expect(view.text()).toContain('Interview.wav')
    expect(view.text()).toContain('25 MB of 100 MB')
    expect(view.text()).toContain('the server then has 50 GB free')
    expect(view.get('progress').attributes('value')).toBe('25')
    await view.get('button').trigger('click')
    expect(upload.stop).toHaveBeenCalledOnce()
  })

  it('offers no stop while the server saves the file', () => {
    const view = mount(LargeUploadRow, { props: { upload: uploading({ sent: 100 * MB, finishing: true }) } })
    expect([view.find('button').exists(), view.text()]).toEqual([false, expect.stringContaining('PRKS saves the file now')])
  })

  it('warns when little is left on the disk, and when the server is away', async () => {
    const view = mount(LargeUploadRow, { props: { upload: uploading({ waiting: true, after: { free: 2 * GB, low: true } }) } })
    await flushPromises()
    expect(view.get('[data-large-upload-low]').text()).toContain('only 2 GB free')
    expect(view.get('[data-large-upload-waiting]').attributes('role')).toBe('status')
  })

  it('reckons the time from what went up since the connection came', () => {
    const upload = uploading({ sent: 40 * MB, from: { sent: 20 * MB, at: 0 } })
    expect(secondsLeft(upload, 1000)).toBeNull()
    expect(secondsLeft(upload, 10_000)).toBe(30)
  })
})
