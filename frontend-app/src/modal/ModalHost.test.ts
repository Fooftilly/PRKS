import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import ModalHost from './ModalHost.vue'
import type { PrksModalHostApi } from './types'

function host(): PrksModalHostApi {
  const api = window.prksModalHost
  if (!api) throw new Error('modal host is not installed')
  return api
}

async function settleFocus(): Promise<void> {
  await nextTick()
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

function pressEscape(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  document.dispatchEvent(event)
  return event
}

function pressTab(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    bubbles: true,
    cancelable: true,
    shiftKey,
  })
  document.dispatchEvent(event)
  return event
}

describe('Vue modal host', () => {
  const mounted: Array<{ unmount: () => void }> = []

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    document.body.innerHTML = ''
    document.body.className = ''
    delete window.prksModalHost
    delete window.requestModalClose
    delete window.prksDismissModalInnerEscapeLayer
    delete window.prksCloseStandalonePageModal
    delete window.prksWorkspaceSnapshot
  })

  function install(): void {
    mounted.push(mount(ModalHost, { attachTo: document.body }))
  }

  it('resolves confirm from OK and keeps the dialog labelled', async () => {
    install()
    const pending = host().confirm({
      title: 'Delete file?',
      message: 'This file will be removed.',
      confirmLabel: 'Delete',
      danger: true,
    })
    await settleFocus()
    const dialog = document.getElementById('prks-modal-confirm')
    expect(dialog?.classList.contains('hidden')).toBe(false)
    expect(dialog?.getAttribute('role')).toBe('alertdialog')
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.getAttribute('aria-labelledby')).toBe('prks-modal-confirm-title')
    expect(dialog?.getAttribute('aria-hidden')).toBe('false')
    expect(document.getElementById('prks-modal-confirm-title')?.textContent).toBe('Delete file?')
    expect(document.getElementById('prks-modal-confirm-desc')?.textContent).toBe('This file will be removed.')
    expect(document.getElementById('prks-modal-confirm-ok')?.textContent).toBe('Delete')
    expect(document.getElementById('prks-modal-confirm-ok')?.classList.contains('prks-btn--danger')).toBe(true)
    document.getElementById('prks-modal-confirm-ok')?.click()
    await expect(pending).resolves.toBe(true)
    expect(dialog?.classList.contains('hidden')).toBe(true)
    expect(dialog?.getAttribute('aria-hidden')).toBe('true')
    expect(host().isConfirmOpen()).toBe(false)
  })

  it('ignores the second click of a double-click on a destructive accept', async () => {
    install()
    const secondClick = (id: string): void => {
      document.getElementById(id)?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    }
    let settled: boolean | null = null
    const danger = host().confirm({ title: 'Delete annotation?', danger: true, confirmLabel: 'Delete' })
    void danger.then((value) => {
      settled = value
    })
    await settleFocus()
    secondClick('prks-modal-confirm-ok')
    secondClick('prks-modal-confirm-scrim')
    await settleFocus()
    expect(settled).toBe(null)
    expect(host().isConfirmOpen()).toBe(true)
    document.getElementById('prks-modal-confirm-ok')?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    await expect(danger).resolves.toBe(true)

    const plain = host().confirm({ title: 'Continue?' })
    await settleFocus()
    secondClick('prks-modal-confirm-ok')
    await expect(plain).resolves.toBe(true)

    let discarded = 0
    host().openUnsavedConfirm(() => {
      discarded += 1
    })
    await settleFocus()
    secondClick('prks-modal-unsaved-confirm-discard')
    secondClick('prks-modal-unsaved-confirm-scrim')
    await nextTick()
    expect(discarded).toBe(0)
    expect(host().isUnsavedConfirmOpen()).toBe(true)
  })

  it('focuses Cancel for a destructive confirm and OK otherwise', async () => {
    install()
    const danger = host().confirm({ title: 'Delete annotation?', danger: true, confirmLabel: 'Delete' })
    await settleFocus()
    expect(document.activeElement).toBe(document.getElementById('prks-modal-confirm-cancel'))
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await danger

    const plain = host().confirm({ title: 'Continue?', danger: false })
    await settleFocus()
    expect(document.activeElement).toBe(document.getElementById('prks-modal-confirm-ok'))
    document.getElementById('prks-modal-confirm-ok')?.click()
    await plain
  })

  it('answers false and calls onAlternative for the third choice only', async () => {
    install()
    let chosen = 0
    const ask = () => host().confirm({
      title: 'Same name', confirmLabel: 'Open it', alternativeLabel: 'Create another', onAlternative: () => { chosen += 1 },
    })
    const button = () => document.getElementById('prks-modal-confirm-alternative')

    const cancelled = ask()
    await settleFocus()
    expect(button()?.textContent?.trim()).toBe('Create another')
    button()?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    expect(host().isConfirmOpen()).toBe(true)
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await expect(cancelled).resolves.toBe(false)
    expect(chosen).toBe(0)

    const another = ask()
    await settleFocus()
    button()?.click()
    await expect(another).resolves.toBe(false)
    expect(chosen).toBe(1)

    const plain = host().confirm({ title: 'Continue?' })
    await settleFocus()
    expect(button()).toBeNull()
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await plain
  })

  it('lets Escape, the scrim, and Cancel dismiss a confirm without closing the feature modal', async () => {
    install()
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="folder-modal" class="modal"><button type="button" id="folder-title-btn">Title</button></div>',
    )
    const ways = ['escape', 'scrim', 'cancel'] as const
    for (const way of ways) {
      const pending = host().confirm({ title: 'Confirm', message: 'Proceed?' })
      await settleFocus()
      if (way === 'escape') pressEscape()
      if (way === 'scrim') document.getElementById('prks-modal-confirm-scrim')?.click()
      if (way === 'cancel') document.getElementById('prks-modal-confirm-cancel')?.click()
      await expect(pending).resolves.toBe(false)
      expect(document.getElementById('folder-modal')?.classList.contains('hidden')).toBe(false)
      expect(host().isConfirmOpen()).toBe(false)
    }
  })

  it('shows an alert as one button, focuses OK, and treats Escape as acknowledgement', async () => {
    install()
    const pending = host().confirm({
      title: 'Offline',
      message: 'PRKS is not reachable.',
      confirmLabel: 'OK',
      alertOnly: true,
    })
    await settleFocus()
    const cancel = document.getElementById('prks-modal-confirm-cancel')
    expect(cancel?.classList.contains('hidden')).toBe(true)
    expect(cancel?.getAttribute('aria-hidden')).toBe('true')
    expect(document.querySelector('.prks-modal-confirm__actions')?.classList.contains('prks-modal-confirm__actions--alertOnly')).toBe(true)
    expect(document.activeElement).toBe(document.getElementById('prks-modal-confirm-ok'))
    const event = pressEscape()
    expect(event.defaultPrevented).toBe(true)
    await expect(pending).resolves.toBe(true)
  })

  it('keeps an open prompt and its text, and shows the alert after it', async () => {
    install()
    const name = host().prompt({ title: 'Rename' })
    await settleFocus()
    const field = document.activeElement as HTMLInputElement
    field.value = 'Reading list'
    field.dispatchEvent(new Event('input'))
    const alerts = ['First', 'Second'].map((title) => host().confirm({ title, message: '', alertOnly: true }))
    await settleFocus()
    expect(field.isConnected && field.value).toBe('Reading list')
    const accept = async () => {
      document.getElementById('prks-modal-confirm-ok')?.click()
      await settleFocus()
    }
    await accept()
    await expect(name).resolves.toBe('Reading list')
    for (const title of ['First', 'Second']) {
      expect(document.getElementById('prks-modal-confirm-title')?.textContent).toBe(title)
      await accept()
    }
    await expect(Promise.all(alerts)).resolves.toEqual([true, true])
  })

  it('renders trusted confirm HTML and leaves plain text unparsed', async () => {
    install()
    const rich = host().confirm({
      title: 'Help',
      messageHtml: '<strong class="prks-help-accent">Keep</strong>',
      alertOnly: true,
    })
    await nextTick()
    const desc = document.getElementById('prks-modal-confirm-desc')
    expect(desc?.classList.contains('prks-modal-confirm__desc--rich')).toBe(true)
    expect(desc?.querySelector('.prks-help-accent')?.textContent).toBe('Keep')
    document.getElementById('prks-modal-confirm-ok')?.click()
    await rich

    const plain = host().confirm({ title: 'Notice', message: '<b>nope</b>' })
    await nextTick()
    const text = document.getElementById('prks-modal-confirm-desc')
    expect(text?.textContent).toBe('<b>nope</b>')
    expect(text?.querySelector('b')).toBeNull()
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await plain
  })

  it('returns trimmed prompt text, null on cancel, and submits a single line with Enter', async () => {
    install()
    const saved = host().prompt({
      title: 'Name on this file',
      message: 'Profile name: Ada.',
      defaultValue: '  Ada Lovelace  ',
      okLabel: 'Save',
    })
    await settleFocus()
    const input = document.querySelector('.prks-modal-prompt__input')
    expect(input).toBeInstanceOf(HTMLInputElement)
    expect(input?.getAttribute('aria-label')).toBe('Name on this file')
    expect(document.querySelector('.prks-modal-prompt__hint')?.textContent).toBe('Profile name: Ada.')
    expect(document.activeElement).toBe(input)
    expect((input as HTMLInputElement).value).toBe('  Ada Lovelace  ')
    input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await expect(saved).resolves.toBe('Ada Lovelace')
    expect(document.querySelector('.prks-modal-prompt__input')).toBeNull()

    const cancelled = host().prompt({ title: 'Edit', defaultValue: 'keep' })
    await settleFocus()
    pressEscape()
    await expect(cancelled).resolves.toBeNull()

    const multiline = host().prompt({
      title: 'Definition',
      defaultValue: 'line',
      multiline: true,
      rows: 8,
    })
    let multilineSettled = false
    void multiline.then(
      () => {
        multilineSettled = true
      },
      () => {
        multilineSettled = true
      },
    )
    await settleFocus()
    const area = document.querySelector('.prks-modal-prompt__input')
    expect(area).toBeInstanceOf(HTMLTextAreaElement)
    expect(area?.classList.contains('prks-modal-prompt__input--multiline')).toBe(true)
    expect((area as HTMLTextAreaElement).rows).toBe(8)
    area?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await nextTick()
    await Promise.resolve()
    expect(host().isConfirmOpen()).toBe(true)
    expect(multilineSettled).toBe(false)
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await expect(multiline).resolves.toBeNull()
  })

  it('asks before the page closes while a new record has a typed name', async () => {
    install()
    const leaveWarns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    const answer = host().prompt({ title: 'New Concept', requiredField: 'Name', okLabel: 'Create' })
    await settleFocus()
    expect(leaveWarns()).toBe(false)
    const input = document.querySelector<HTMLInputElement>('.prks-modal-prompt__input')!
    for (const [text, warns] of [['Alienation', true], ['', false], ['Reification', true]] as const) {
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      expect(leaveWarns()).toBe(warns)
    }
    document.getElementById('prks-modal-confirm-ok')!.click()
    await expect(answer).resolves.toBe('Reification')
    expect(leaveWarns()).toBe(false)
  })

  it('asks for the name of a new record: refuses an empty one and keeps typed text', async () => {
    install()
    const answer = host().prompt({ title: 'New Concept', requiredField: 'Name', okLabel: 'Create' })
    await settleFocus()
    const input = document.querySelector<HTMLInputElement>('.prks-modal-prompt__input')!
    expect(input.labels?.[0]?.textContent).toContain('Name')
    expect(input.getAttribute('aria-required')).toBe('true')
    document.getElementById('prks-modal-confirm-ok')!.click()
    await nextTick()
    const error = document.getElementById(input.getAttribute('aria-describedby')!)!
    expect(error.textContent).toBe('Name is required.')
    expect(host().isConfirmOpen()).toBe(true)

    input.value = 'Alienation'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(error.textContent).toBe('')
    for (const leave of [
      pressEscape,
      () => document.getElementById('prks-modal-confirm-cancel')!.click(),
      () => document.querySelector<HTMLButtonElement>('.prks-modal-confirm__close')!.click(),
    ]) {
      leave()
      await nextTick()
      expect(host().isUnsavedConfirmOpen()).toBe(true)
      document.getElementById('prks-modal-unsaved-confirm-cancel')!.click()
      await nextTick()
      expect(input.value).toBe('Alienation')
    }
    document.getElementById('prks-modal-confirm-ok')!.click()
    await expect(answer).resolves.toBe('Alienation')
  })

  describe('from a button whose action is still running', () => {
    function busyButton(): HTMLButtonElement {
      const button = document.createElement('button')
      document.body.appendChild(button)
      button.focus()
      return button
    }

    async function closePrompt(button: HTMLButtonElement): Promise<void> {
      const pending = host().prompt({ title: 'New Argument' })
      button.disabled = true
      await settleFocus()
      pressEscape()
      await pending
    }

    it('gives focus back once the button is enabled', async () => {
      install()
      const button = busyButton()
      await closePrompt(button)
      expect(document.activeElement).toBe(document.body)
      button.disabled = false
      await settleFocus()
      expect(document.activeElement).toBe(button)
    })

    it('leaves focus where the user moved it meanwhile', async () => {
      install()
      const button = busyButton()
      const other = document.createElement('button')
      document.body.appendChild(other)
      await closePrompt(button)
      other.focus()
      button.disabled = false
      await settleFocus()
      expect(document.activeElement).toBe(other)
    })

    it('gives focus back after the alert that follows the prompt', async () => {
      install()
      const button = busyButton()
      await closePrompt(button)
      const alert = host().confirm({ title: 'Could not create', alertOnly: true })
      await settleFocus()
      button.disabled = false
      await settleFocus()
      expect(document.activeElement?.id).toBe('prks-modal-confirm-ok')
      pressEscape()
      await alert
      expect(document.activeElement).toBe(button)
    })
  })

  describe('a multi-line prompt', () => {
    const area = () => document.querySelector<HTMLTextAreaElement>('.prks-modal-prompt__input--multiline')!
    async function open(options: { unsaved?: boolean } = {}) {
      install()
      const answer = host().prompt({ title: 'Definition', defaultValue: 'old', multiline: true, ...options })
      await settleFocus()
      return { answer, dialog: document.getElementById('prks-modal-unsaved-confirm')! }
    }
    async function type(value: string) {
      area().value = value
      area().dispatchEvent(new Event('input'))
      await nextTick()
    }

    for (const way of ['escape', 'scrim', 'cancel'] as const) {
      it(`asks before ${way} drops typed text, and keeps it on Cancel`, async () => {
        const { answer, dialog } = await open()
        await type('new')
        const leave = () => (way === 'escape' ? pressEscape()
          : document.getElementById(`prks-modal-confirm-${way}`)!.click())
        leave()
        await settleFocus()
        expect(dialog.classList.contains('hidden')).toBe(false)
        expect(document.activeElement?.id).toBe('prks-modal-unsaved-confirm-cancel')
        pressTab()
        expect(dialog.contains(document.activeElement)).toBe(true)
        pressEscape()
        await nextTick()
        expect(dialog.classList.contains('hidden')).toBe(true)
        expect(area().value).toBe('new')
        expect(document.activeElement).toBe(area())
        leave()
        await settleFocus()
        document.getElementById('prks-modal-unsaved-confirm-discard')!.click()
        await expect(answer).resolves.toBeNull()
        expect(host().isConfirmOpen()).toBe(false)
      })
    }

    it('closes without a question when nothing changed', async () => {
      const { answer } = await open()
      await type(' old ')
      pressEscape()
      await expect(answer).resolves.toBeNull()
      expect(host().isUnsavedConfirmOpen()).toBe(false)
    })

    it('asks about a draft that was unsaved when it opened', async () => {
      const { answer } = await open({ unsaved: true })
      pressEscape()
      expect(host().isUnsavedConfirmOpen()).toBe(true)
      document.getElementById('prks-modal-unsaved-confirm-discard')!.click()
      await expect(answer).resolves.toBeNull()
    })

    it.each([{ ctrlKey: true }, { metaKey: true }])('saves on Enter with %o', async (modifier) => {
      const { answer } = await open()
      await type('new')
      area().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...modifier }))
      await expect(answer).resolves.toBe('new')
    })

    it('takes its question with it when another dialog replaces it', async () => {
      const { answer } = await open()
      await type('new')
      pressEscape()
      const next = host().confirm({ title: 'Other' })
      await expect(answer).resolves.toBeNull()
      expect(host().isUnsavedConfirmOpen()).toBe(false)
      document.getElementById('prks-modal-confirm-ok')!.click()
      await expect(next).resolves.toBe(true)
    })
  })

  it('stacks unsaved dismissal above a feature modal and focuses Cancel', async () => {
    install()
    const opener = document.createElement('button')
    opener.id = 'folder-opener'
    opener.type = 'button'
    document.body.appendChild(opener)
    opener.focus()
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="folder-modal" class="modal"><button type="button" id="inside">Inside</button></div>',
    )
    let discarded = 0
    host().openUnsavedConfirm(() => {
      discarded += 1
    })
    await settleFocus()
    const dialog = document.getElementById('prks-modal-unsaved-confirm')
    expect(dialog?.classList.contains('hidden')).toBe(false)
    expect(dialog?.getAttribute('role')).toBe('alertdialog')
    expect(document.getElementById('prks-modal-unsaved-confirm-title')?.textContent).toBe('Discard unsaved changes?')
    expect(document.getElementById('prks-modal-unsaved-confirm-discard')?.classList.contains('prks-btn--danger')).toBe(true)
    expect(document.activeElement?.id).toBe('prks-modal-unsaved-confirm-cancel')
    pressEscape()
    await nextTick()
    expect(dialog?.classList.contains('hidden')).toBe(true)
    expect(document.getElementById('folder-modal')?.classList.contains('hidden')).toBe(false)
    expect(discarded).toBe(0)
    expect(document.activeElement).toBe(opener)

    opener.focus()
    host().openUnsavedConfirm(() => {
      discarded += 1
    })
    await settleFocus()
    document.getElementById('prks-modal-unsaved-confirm-scrim')?.click()
    await nextTick()
    expect(host().isUnsavedConfirmOpen()).toBe(false)
    expect(discarded).toBe(0)

    host().openUnsavedConfirm(() => {
      discarded += 1
    })
    await settleFocus()
    document.getElementById('prks-modal-unsaved-confirm-discard')?.click()
    await nextTick()
    expect(discarded).toBe(1)
    expect(host().isUnsavedConfirmOpen()).toBe(false)
  })

  it('does not restore unsaved focus when the feature shell asks it not to', async () => {
    install()
    const opener = document.createElement('button')
    opener.type = 'button'
    document.body.appendChild(opener)
    opener.focus()
    host().openUnsavedConfirm(null)
    await settleFocus()
    const other = document.createElement('button')
    other.type = 'button'
    document.body.appendChild(other)
    other.focus()
    host().hideUnsavedConfirm({ restoreFocus: false })
    await nextTick()
    expect(document.activeElement).toBe(other)
    expect(host().isUnsavedConfirmOpen()).toBe(false)
  })

  it('cycles Tab inside the top dialog and not into the feature modal', async () => {
    install()
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="work-modal" class="modal"><button type="button" id="work-outside">Outside</button><button type="button" id="work-last">Last</button></div>',
    )
    const pending = host().confirm({ title: 'Confirm', danger: false })
    await settleFocus()
    const ok = document.getElementById('prks-modal-confirm-ok')
    const cancel = document.getElementById('prks-modal-confirm-cancel')
    ok?.focus()
    const forward = pressTab(false)
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cancel)
    const backward = pressTab(true)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(ok)
    expect(document.activeElement).not.toBe(document.getElementById('work-outside'))
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await pending
  })

  it('settles a replaced confirm as cancelled so it cannot commit later', async () => {
    install()
    const first = host().confirm({ title: 'First' })
    const second = host().confirm({ title: 'Second', message: 'Later' })
    await expect(first).resolves.toBe(false)
    await nextTick()
    expect(document.getElementById('prks-modal-confirm-title')?.textContent).toBe('Second')
    document.getElementById('prks-modal-confirm-ok')?.click()
    await expect(second).resolves.toBe(true)
  })

  it('routes feature-modal Escape through the shared lifecycle', async () => {
    install()
    const reasons: string[] = []
    window.requestModalClose = (reason?: string) => {
      reasons.push(String(reason))
      return true
    }
    document.body.classList.add('prks-workspace-dragging')
    document.body.insertAdjacentHTML('beforeend', '<div id="settings-modal" class="modal"></div>')
    const dragged = pressEscape()
    expect(dragged.defaultPrevented).toBe(false)
    expect(reasons).toEqual([])
    document.body.classList.remove('prks-workspace-dragging')

    let inner = 0
    window.prksDismissModalInnerEscapeLayer = () => {
      inner += 1
      return true
    }
    const layered = pressEscape()
    expect(layered.defaultPrevented).toBe(true)
    expect(inner).toBe(1)
    expect(reasons).toEqual([])
    window.prksDismissModalInnerEscapeLayer = () => false

    let closedStandalone = 0
    window.prksCloseStandalonePageModal = () => {
      closedStandalone += 1
      return true
    }
    pressEscape()
    expect(closedStandalone).toBe(1)
    expect(reasons).toEqual([])
    window.prksCloseStandalonePageModal = () => false

    pressEscape()
    expect(reasons).toEqual(['escape'])

    const pending = host().confirm({ title: 'Above' })
    await nextTick()
    reasons.length = 0
    pressEscape()
    await expect(pending).resolves.toBe(false)
    expect(reasons).toEqual([])
  })

  it('traps Tab inside an open feature modal on every layout', async () => {
    install()
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="person-modal" class="modal"><button type="button" id="person-first">First</button><button type="button" id="person-last">Last</button></div>',
    )
    const last = document.getElementById('person-last')
    last?.focus()
    const event = pressTab(false)
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement?.id).toBe('person-first')
  })

  it('restores annotation Delete on the drawer that opened the confirm', async () => {
    install()
    function drawer(tabId: string) {
      const tile = document.createElement('div')
      tile.className = 'prks-tile'
      tile.setAttribute('data-prks-tab-id', tabId)
      const pane = document.createElement('div')
      pane.className = 'work-pdf-pane'
      const aside = document.createElement('aside')
      aside.setAttribute('data-prks-role', 'pdf-annotation-drawer')
      aside.setAttribute('data-prks-owner-tab-id', tabId)
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'annotation-row__delete'
      button.textContent = tabId
      aside.appendChild(button)
      pane.appendChild(aside)
      tile.appendChild(pane)
      document.body.appendChild(tile)
      return { aside, button }
    }
    const main = drawer('main')
    const side = drawer('side')
    window.prksWorkspaceSnapshot = () => ({ focusedTabId: 'side' })
    side.button.focus()
    const pending = host().confirm({ title: 'Delete annotation?', danger: true, confirmLabel: 'Delete' })
    await settleFocus()
    side.button.remove()
    const fresh = document.createElement('button')
    fresh.type = 'button'
    fresh.className = 'annotation-row__delete'
    fresh.textContent = 'side replacement'
    side.aside.appendChild(fresh)
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await pending
    expect(document.activeElement).toBe(fresh)
    expect(document.activeElement).not.toBe(main.button)

    const again = host().confirm({ title: 'Delete annotation?', danger: true })
    await settleFocus()
    fresh.replaceWith(side.button)
    window.prksWorkspaceSnapshot = () => ({ focusedTabId: 'main' })
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await again
    expect(document.activeElement).not.toBe(side.button)
  })

  it('does not move focus into a tile that no longer owns the workspace', async () => {
    install()
    const tile = document.createElement('div')
    tile.className = 'prks-tile'
    tile.setAttribute('data-prks-tab-id', 'side')
    const opener = document.createElement('button')
    opener.type = 'button'
    opener.textContent = 'Side'
    tile.appendChild(opener)
    document.body.appendChild(tile)
    window.prksWorkspaceSnapshot = () => ({ focusedTabId: 'main' })
    opener.focus()
    const pending = host().confirm({ title: 'Delete annotation?', danger: true })
    await settleFocus()
    document.getElementById('prks-modal-confirm-cancel')?.click()
    await pending
    expect(document.activeElement).not.toBe(opener)
  })
})
