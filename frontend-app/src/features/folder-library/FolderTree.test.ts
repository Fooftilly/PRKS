import '../../../../frontend/js/research-links.js'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import FolderTree from './FolderTree.vue'
import type { FolderRow } from './types'

afterEach(() => {
  delete window.prksIcon
  delete window.prksRefreshIcons
})

const folders: FolderRow[] = [
  { id: 'parent', title: 'Parent', parent_id: null, child_count: 1, work_count: 0 },
  { id: 'child', title: 'Child', parent_id: 'parent', child_count: 0, work_count: 2 },
]

describe('FolderTree presentation', () => {
  it('renders collapsed rows from state and toggles one pane of ids', async () => {
    const expanded = new Set<string>()
    const toggled: string[] = []
    const wrapper = mount(FolderTree, {
      props: {
        folders,
        expandedIds: expanded,
        onToggle: (id: string) => toggled.push(id),
      },
    })
    const row = wrapper.get('.prks-folder-tree__row[data-folder-id="parent"]')
    expect(row.attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('.prks-folder-tree__branch').classes()).toContain('is-collapsed')
    const branch = wrapper.get('.prks-folder-tree__branch')
    expect(branch.attributes('inert')).toBeDefined()
    expect(branch.get('.prks-folder-tree__row').attributes('aria-expanded')).toBeUndefined()
    expect(branch.get('a .prks-folder-tree__meta').text()).toBe('2 files')
    expect(wrapper.get('.prks-folder-tree__link').attributes('href')).toBe('#/folders/parent')
    await wrapper.get('.prks-folder-tree__toggle').trigger('click')
    expect(toggled).toEqual(['parent'])
    await wrapper.setProps({ expandedIds: new Set(['parent']) })
    await nextTick()
    expect(wrapper.get('.prks-folder-tree__row[data-folder-id="parent"]').attributes('aria-expanded')).toBe('true')
    expect(branch.attributes('inert')).toBeUndefined()
    expect(wrapper.get('.prks-folder-tree__branch').classes()).not.toContain('is-collapsed')
  })

  it('offers one first-file action when the catalogue and search are empty', async () => {
    const created: string[] = []
    const wrapper = mount(FolderTree, {
      props: {
        folders: [],
        onCreate: (query: string) => created.push(query),
      },
    })
    expect(wrapper.text()).toContain('No folders yet.')
    await wrapper.get('.prks-btn--primary').trigger('click')
    expect(wrapper.emitted('newFile')).toHaveLength(1)
    expect(wrapper.get('.prks-folder-tree__empty-state').findAll('button')).toHaveLength(1)
    await wrapper.setProps({ filterQuery: 'zzz' })
    await wrapper.get('[data-prks-create-folder-query]').trigger('click')
    expect(created).toEqual(['zzz'])
    expect(wrapper.text()).not.toContain('New File')
    expect(wrapper.text()).toContain('No folders match your search.')
    await wrapper.setProps({ folders })
    expect(wrapper.text()).toContain('Create folder "zzz"')
  })

  it('shows a Folder with a similar title before the offer to create one', async () => {
    const wrapper = mount(FolderTree, {
      props: { folders: [{ ...folders[0], id: 'j', title: 'Časopisi', parent_id: null }], filterQuery: 'Casopsii' },
    })
    expect(wrapper.get('[data-prks-role="folder-tree-similar"]').text()).toBe('No folder has this name. These are similar:')
    const row = wrapper.get('.prks-folder-tree__row--match')
    const create = wrapper.get('[data-prks-create-folder-query="Casopsii"]')
    expect(row.text()).toContain('Časopisi')
    expect(row.element.compareDocumentPosition(create.element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    await wrapper.setProps({ filterQuery: 'casopisi' })
    expect(wrapper.find('[data-prks-role="folder-tree-similar"]').exists()).toBe(false)
    expect(wrapper.findAll('.prks-folder-tree__row--match')).toHaveLength(1)
  })

  it('refreshes lucide placeholders on the owning tree host', async () => {
    const refreshed: ParentNode[] = []
    window.prksIcon = () => '<i data-lucide="folder"></i>'
    window.prksRefreshIcons = (root) => {
      if (root) refreshed.push(root)
    }
    const host = document.createElement('div')
    host.setAttribute('data-prks-folder-tree-host', '')
    document.body.appendChild(host)
    const wrapper = mount(FolderTree, {
      props: { folders, expandedIds: new Set<string>() },
      attachTo: host,
    })
    await nextTick()
    expect(refreshed.some((root) => root === host)).toBe(true)
    expect(refreshed.every((root) => root === host || host.contains(root))).toBe(true)
    wrapper.unmount()
    host.remove()
  })
})
