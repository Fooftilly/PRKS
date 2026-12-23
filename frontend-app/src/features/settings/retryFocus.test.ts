import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { retryWithFocus } from './retryFocus'

let wrapper: VueWrapper | null = null
afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

function panel(result: { failed: boolean; controls: boolean }) {
  return defineComponent({
    setup() {
      const failed = ref(true)
      const run = async () => {
        await Promise.resolve()
        failed.value = result.failed
      }
      return () =>
        h('section', { role: 'tabpanel', tabindex: '0', id: 'panel' }, [
          h('div', { class: 'part' }, [
            failed.value
              ? h('button', { id: 'retry', onClick: (event: Event) => retryWithFocus(event, run) }, 'Retry')
              : result.controls
                ? h('input', { id: 'first' })
                : h('p', 'Nothing to change.'),
          ]),
        ])
    },
  })
}

async function retry(result: { failed: boolean; controls: boolean }): Promise<void> {
  wrapper = mount(panel(result), { attachTo: document.body })
  const button = wrapper.get('#retry').element as HTMLButtonElement
  button.focus()
  button.click()
  await flushPromises()
}

/** A control before the Retry stays; the failure text and the Retry are replaced. */
function sectioned(replacement: 'list' | 'text') {
  return defineComponent({
    setup() {
      const failed = ref(true)
      const run = async () => {
        await Promise.resolve()
        failed.value = false
      }
      return () =>
        h('section', { role: 'tabpanel', id: 'panel' }, [
          h('div', { class: 'part' }, [
            h('button', { id: 'before' }, 'Sign out'),
            ...(failed.value
              ? [h('p', 'Could not read.'), h('button', { id: 'retry', onClick: (event: Event) => retryWithFocus(event, run) }, 'Retry')]
              : replacement === 'list'
                ? [h('ul', [h('li', [h('button', { id: 'row' }, 'End')])])]
                : [h('p', 'Nothing to change.')]),
          ]),
          h('div', { class: 'later' }, [h('button', { id: 'later' }, 'Later')]),
        ])
    },
  })
}

async function retrySectioned(replacement: 'list' | 'text'): Promise<void> {
  wrapper = mount(sectioned(replacement), { attachTo: document.body })
  const button = wrapper.get('#retry').element as HTMLButtonElement
  button.focus()
  button.click()
  await flushPromises()
}

describe('retryWithFocus', () => {
  it('moves focus to the first control that replaces the Retry', async () => {
    await retry({ failed: false, controls: true })
    expect(document.activeElement?.id).toBe('first')
  })

  it('moves focus to the panel when nothing in it can take focus', async () => {
    await retry({ failed: false, controls: false })
    expect(document.activeElement?.id).toBe('panel')
  })

  it('moves focus to what replaced the Retry, not to a control before it', async () => {
    await retrySectioned('list')
    expect(document.activeElement?.id).toBe('row')
  })

  it('moves focus forward past a replacement without controls', async () => {
    await retrySectioned('text')
    expect(document.activeElement?.id).toBe('later')
  })

  it('keeps focus on a Retry that stays after another failure', async () => {
    await retry({ failed: true, controls: true })
    expect(document.activeElement?.id).toBe('retry')
  })

  it('leaves focus the user moved elsewhere', async () => {
    wrapper = mount(panel({ failed: false, controls: true }), { attachTo: document.body })
    const outside = document.createElement('button')
    document.body.append(outside)
    const button = wrapper.get('#retry').element as HTMLButtonElement
    button.focus()
    button.click()
    outside.focus()
    await flushPromises()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })
})
