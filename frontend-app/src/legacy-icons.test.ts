import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import PrksIcon from './components/PrksIcon.vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import lucideSource from '../../frontend/vendor/lucide/lucide.min.js?raw'
import iconsSource from '../../frontend/js/icons.js?raw'

type IconWindow = Window & {
  lucide: { createIcons: (options?: unknown) => void }
  prksRefreshIcons: (root?: ParentNode) => void
}

const win = window as unknown as IconWindow

describe('prksRefreshIcons', () => {
  beforeEach(() => {
    document.body.innerHTML = '<i data-lucide="search" class="prks-icon"></i>'
    new Function(lucideSource).call(window)
    new Function(iconsSource)()
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('batches a list of Vue action icons into one refresh per render', async () => {
    const refresh = vi.spyOn(win, 'prksRefreshIcons')
    const list = mount(defineComponent({
      props: { name: String },
      render() {
        return h('div', Array.from({ length: 50 }, () => h(PrksIcon, { name: this.name })))
      },
    }), { props: { name: 'pencil' }, attachTo: document.body })
    try {
      await nextTick()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(list.findAll('svg[data-lucide="pencil"]')).toHaveLength(50)
      await list.setProps({ name: 'check' })
      await nextTick()
      expect(refresh).toHaveBeenCalledTimes(2)
      expect(list.findAll('svg[data-lucide="check"]')).toHaveLength(50)
    } finally {
      list.unmount()
      refresh.mockRestore()
    }
  })

  it('converts each placeholder in the document and leaves drawn icons alone', () => {
    const drawn = document.querySelector('svg[data-lucide="search"]')
    expect(drawn).not.toBeNull()

    const createIcons = vi.spyOn(win.lucide, 'createIcons')
    win.prksRefreshIcons()
    expect(createIcons).not.toHaveBeenCalled()

    const host = document.createElement('div')
    host.innerHTML = '<i data-lucide="plus"></i>'
    document.body.append(host)
    win.prksRefreshIcons()
    expect(createIcons).toHaveBeenCalledTimes(1)
    expect(host.querySelector('svg[data-lucide="plus"]')).not.toBeNull()
    expect(document.querySelector('svg[data-lucide="search"]')).toBe(drawn)
    expect(document.querySelector('[data-lucide]:not(svg)')).toBeNull()
  })
})
