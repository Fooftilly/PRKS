import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import CreateFormsHost from './CreateFormsHost.vue'
import { beginOpening, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { saveNewFile } from './new-file/save'

vi.mock('./new-file/save', async (original) => ({ ...(await original<typeof import('./new-file/save')>()), saveNewFile: vi.fn() }))

const MARKS = [
  'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged', 'prksMarkWorksBrowseChanged',
  'prksMarkRecentlyAddedChanged', 'prksMarkFoldersDomainChanged', 'prksMarkRecentChanged',
]
const w = window as unknown as Record<string, unknown>

afterEach(() => {
  resetDialogsForTest()
  document.body.innerHTML = ''
  for (const name of MARKS) delete w[name]
})

describe('New File form', () => {
  it('stales the cached pages that show a new file, and never Recent', async () => {
    const called: string[] = []
    for (const name of MARKS) w[name] = () => called.push(name)
    const wrapper = mount(CreateFormsHost, { attachTo: document.body })
    showDialog('work-modal')
    beginOpening('work-modal')
    document.querySelector<HTMLButtonElement>('#save-work-btn')!.click()
    await vi.waitFor(() => expect(saveNewFile).toHaveBeenCalledOnce())
    const { markCreated } = vi.mocked(saveNewFile).mock.calls[0]![0]

    const cards = ['prksMarkFoldersDomainChanged', 'prksMarkRecentlyAddedChanged', 'prksMarkWorksBrowseChanged']
    markCreated({ people: false })
    expect(called.splice(0).sort()).toEqual(cards)
    markCreated({ people: true })
    expect(called.sort()).toEqual([...cards, 'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged'].sort())
    wrapper.unmount()
  })
})
