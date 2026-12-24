/** Opening and closing a feature modal of the page: its unsaved check and where the focus goes. */
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import uiSource from '../../../frontend/js/ui.js?raw'
import ModalHost from './ModalHost.vue'

const page = window as unknown as {
  eval: (code: string) => void
  openModal: (id: string, options?: { returnFocus?: Element }) => void
  closeModals: () => void
  requestModalClose: (reason?: string) => boolean
  prksConfirmDialog: (options: { title: string }) => Promise<boolean>
  prksPromptTextDialog: (options: { title: string }) => Promise<string | null>
  __prksModalFocusRestore?: Element | null
}
const byId = (id: string) => document.getElementById(id)!
const visible = (id: string) => !byId(id).classList.contains('hidden')
const unsavedOpen = () => window.prksModalHost!.isUnsavedConfirmOpen()
async function frames() {
  await nextTick()
  for (let i = 0; i < 2; i += 1) await new Promise((resolve) => { requestAnimationFrame(resolve) })
}

let host: VueWrapper

beforeAll(() => { page.eval(uiSource) })

beforeEach(() => {
  document.body.innerHTML = `
    <button id="opener"></button><button id="other"></button>
    <div id="modal-backdrop" class="hidden"></div>
    <div id="folder-modal" class="modal hidden"><input id="title"></div>
    <div id="second-modal" class="modal hidden"><input id="second-title"></div>`
  page.__prksModalFocusRestore = null
  host = mount(ModalHost, { attachTo: document.body })
  byId('opener').focus()
})

afterEach(() => { host.unmount() })

function type(value: string) {
  (byId('title') as HTMLInputElement).value = value
}

describe('closing a feature modal', () => {
  it('closes an unchanged form at once', () => {
    page.openModal('folder-modal')
    expect(page.requestModalClose()).toBe(true)
    expect(visible('folder-modal')).toBe(false)
  })

  it.each([
    ['in the frame it opened', () => {}],
    ['later', frames],
  ])('asks about text typed %s', async (_when, wait) => {
    page.openModal('folder-modal')
    await wait()
    type('Draft')
    await frames()
    expect(page.requestModalClose()).toBe(false)
    expect(visible('folder-modal')).toBe(true)
    expect(unsavedOpen()).toBe(true)
  })

  it('does nothing while a question is open above it', async () => {
    page.openModal('folder-modal')
    const answer = page.prksConfirmDialog({ title: 'Delete it?' })
    await nextTick()
    expect(page.requestModalClose()).toBe(false)
    expect(visible('folder-modal')).toBe(true)
    byId('prks-modal-confirm-cancel').click()
    await expect(answer).resolves.toBe(false)
  })
})

describe('the focus after a feature modal', () => {
  it('returns to the control that opened it', () => {
    page.openModal('folder-modal')
    byId('title').focus()
    page.closeModals()
    expect(document.activeElement).toBe(byId('opener'))
  })

  it('returns to the control that the opener named, while that is in the page', () => {
    page.openModal('folder-modal', { returnFocus: byId('other') })
    page.closeModals()
    expect(document.activeElement).toBe(byId('other'))

    byId('opener').focus()
    page.openModal('folder-modal', { returnFocus: document.createElement('button') })
    byId('title').focus()
    page.closeModals()
    expect(document.activeElement).toBe(byId('opener'))
  })

  it('returns to the first opener when one modal replaced another', () => {
    page.openModal('folder-modal')
    byId('title').focus()
    page.openModal('second-modal')
    expect(visible('folder-modal')).toBe(false)
    byId('second-title').focus()
    page.closeModals()
    expect(document.activeElement).toBe(byId('opener'))
  })

  it('is not taken back by the unsaved question that closed with it', async () => {
    page.openModal('folder-modal')
    await frames()
    byId('title').focus()
    type('Draft')
    page.requestModalClose()
    await frames()
    page.closeModals()
    await frames()
    expect(unsavedOpen()).toBe(false)
    expect(document.activeElement).toBe(byId('opener'))
  })

  it('stays in a modal that replaced one with an open unsaved question', async () => {
    page.openModal('folder-modal')
    await frames()
    byId('title').focus()
    type('Draft')
    page.requestModalClose()
    await frames()
    page.openModal('second-modal')
    byId('second-title').focus()
    await frames()
    expect(unsavedOpen()).toBe(false)
    expect(document.activeElement).toBe(byId('second-title'))
  })
})

it('passes the wording of a text question to the dialog', async () => {
  const answer = page.prksPromptTextDialog({ title: 'Credited as' })
  await nextTick()
  expect(byId('prks-modal-confirm').textContent).toContain('Credited as')
  byId('prks-modal-confirm-cancel').click()
  await expect(answer).resolves.toBeNull()
})
