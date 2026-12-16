import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import WorkMetadataEditor from './WorkMetadataEditor.vue'
import { blankWorkMetaDraft, workMetaGroupFields } from './metadata-draft'
import type { WorkMetadataChrome, WorkMetadataGroupChrome } from './metadata-session'

function group(fields: readonly string[], disabled: string): WorkMetadataGroupChrome {
  return {
    status: '', saveDisabled: true, conflicts: [],
    fields: Object.fromEntries(fields.map((field) => [field, { disabled: field === disabled, title: '' }])),
  }
}

describe('WorkMetadataEditor field inputs', () => {
  it('keeps publication inputs mounted and opens them for a conflict on one of them', async () => {
    const chrome: WorkMetadataChrome = { groups: {}, fieldError: null }
    const wrapper = mount(WorkMetadataEditor, {
      props: { workId: 'W-1', sourceKind: 'pdf', draft: blankWorkMetaDraft(), chrome },
    })
    const details = wrapper.get('details.work-publication')
    const journal = details.get('#meta-journal').element
    expect(details.attributes('open')).toBeUndefined()
    const bib = group(workMetaGroupFields('bib', 'pdf'), '')
    const conflict = { opId: 'op-1', field: 'publisher', group: 'bib', text: 'Publisher changed', actions: [] }
    await wrapper.setProps({ chrome: { ...chrome, groups: { bib: { ...bib, conflicts: [conflict] } } } })
    expect(details.attributes('open')).toBeUndefined()
    await wrapper.setProps({
      chrome: { ...chrome, groups: { bib: { ...bib, conflicts: [{ ...conflict, field: 'journal', text: 'Journal changed' }] } } },
    })
    expect(details.attributes('open')).toBeDefined()
    expect(details.get('#meta-journal').element).toBe(journal)
    wrapper.unmount()
  })

  it('names the current progress and moves one keyboard stop through the status buttons', async () => {
    const draft = { ...blankWorkMetaDraft(), status: 'In Progress' }
    const chrome: WorkMetadataChrome = {
      fieldError: null,
      groups: {
        identity: group(['title', 'doc_type'], ''),
        status: group(['status'], ''),
        bib: group([], ''),
      },
    }
    const wrapper = mount(WorkMetadataEditor, {
      attachTo: document.body,
      props: { workId: 'W-1', sourceKind: 'pdf', draft, chrome },
    })
    try {
      const radios = wrapper.findAll('[role="radio"]')
      expect(radios.map(r => r.attributes('tabindex'))).toEqual(['-1', '-1', '0', '-1', '-1'])
      expect(wrapper.get('.work-meta-editor__progress span').text()).toBe(radios[2].attributes('aria-label'))
      await radios[2].trigger('keydown', { key: 'ArrowRight' })
      expect(document.activeElement).toBe(radios[3].element)
      expect(wrapper.emitted('updateField')).toEqual([['status', 'Completed']])
      await wrapper.setProps({ draft: { ...draft, status: 'Completed' } })
      expect(radios[3].attributes('tabindex')).toBe('0')
      expect(wrapper.get('.work-meta-editor__progress span').text()).toBe(radios[3].attributes('aria-label'))
      await radios[3].trigger('keydown', { key: 'Home' })
      await radios[0].trigger('keydown', { key: 'ArrowLeft' })
      expect(document.activeElement).toBe(radios[4].element)
      expect(wrapper.emitted('updateField')?.slice(-2)).toEqual([['status', 'Not Started'], ['status', 'Paused']])
    } finally {
      wrapper.unmount()
    }
  })

  it('disables only the input of the field the editor holds off', () => {
    const groups = {
      identity: workMetaGroupFields('identity', 'pdf'),
      status: workMetaGroupFields('status', 'pdf'),
      bib: workMetaGroupFields('bib', 'pdf'),
    }
    const all = Object.values(groups).flat()
    const checked: string[] = []
    for (const held of all) {
      const chrome: WorkMetadataChrome = {
        fieldError: null,
        groups: {
          identity: group(groups.identity, held),
          status: group(groups.status, held),
          bib: group(groups.bib, held),
        },
      }
      const wrapper = mount(WorkMetadataEditor, {
        props: { workId: 'W-1', sourceKind: 'pdf', draft: blankWorkMetaDraft(), chrome },
      })
      const inputs = wrapper.findAll('input[data-prks-work-field]:not([type=hidden]), textarea[data-prks-work-field]')
      if (inputs.some((input) => input.attributes('data-prks-work-field') === held)) checked.push(held)
      for (const input of inputs) {
        const field = input.attributes('data-prks-work-field')
        expect(input.attributes('disabled') !== undefined, `${field} while ${held} is held`).toBe(field === held)
      }
      wrapper.unmount()
    }
    expect(checked).toEqual(expect.arrayContaining(['publisher', 'location', 'doi', 'journal', 'thumb_page']))
  })
})
