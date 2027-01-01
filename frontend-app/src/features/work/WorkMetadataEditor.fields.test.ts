import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import '../../../../frontend/js/sync-diagnostics.js'
import WorkMetadataEditor from './WorkMetadataEditor.vue'
import { blankWorkMetaDraft, workMetaGroupFields } from './metadata-draft'
import type { WorkMetadataChrome, WorkMetadataGroupChrome } from './metadata-session'

function group(fields: readonly string[], disabled: string): WorkMetadataGroupChrome {
  return {
    status: '', saveDisabled: true, conflicts: [],
    fields: Object.fromEntries(fields.map((field) => [field, { disabled: field === disabled, title: '' }])),
  }
}

const onPaper = () => ({ ...blankWorkMetaDraft(), copy_kind: 'paper', quote_permission: 'Yes', archive_name: 'State Archive' })

vi.mock('../../api/copy-places', () => ({ readCopyPlaces: async () => [] }))

describe('WorkMetadataEditor field inputs', () => {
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
      props: { workId: 'W-1', formKind: 'pdf', draft, chrome },
    })
    try {
      const radios = wrapper.findAll('[role="radio"]')
      expect(radios.map(r => r.attributes('tabindex'))).toEqual(['-1', '-1', '0', '-1', '-1'])
      expect(radios.map(r => r.text())).toEqual(radios.map(r => r.attributes('aria-label')))
      await radios[2].trigger('keydown', { key: 'ArrowRight' })
      expect(document.activeElement).toBe(radios[3].element)
      expect(wrapper.emitted('updateField')).toEqual([['status', 'Completed']])
      await wrapper.setProps({ draft: { ...draft, status: 'Completed' } })
      expect(radios[3].attributes('tabindex')).toBe('0')
      await radios[3].trigger('keydown', { key: 'Home' })
      await radios[0].trigger('keydown', { key: 'ArrowLeft' })
      expect(document.activeElement).toBe(radios[4].element)
      expect(wrapper.emitted('updateField')?.slice(-2)).toEqual([['status', 'Not Started'], ['status', 'Paused']])
    } finally {
      wrapper.unmount()
    }
  })

  it('asks of a recording what a recording has, and keeps a filled field in view', async () => {
    const chrome: WorkMetadataChrome = { fieldError: null, groups: { bib: group(['quote_permission'], '') } }
    const draft = { ...blankWorkMetaDraft(), doc_type: 'audio' }
    const wrapper = mount(WorkMetadataEditor, { props: { workId: 'W-1', formKind: 'audio', draft, chrome } })
    const has = (id: string) => wrapper.find(`#${id}`).exists()
    expect(wrapper.get('label[for="meta-date"]').text()).toBe('Date of the recording')
    expect(wrapper.get('label[for="meta-location"]').text()).toBe('Place of the recording')
    expect(wrapper.get('.work-publication').attributes('open')).toBeDefined()
    expect(['meta-edition', 'meta-pages', 'meta-isbn', 'meta-thumb-page', 'meta-copy-kind'].filter(has)).toEqual([])
    await wrapper.get('#meta-quote-permission').setValue('Ask first')
    expect(wrapper.emitted('updateField')).toEqual([['quote_permission', 'Ask first']])
    await wrapper.setProps({ draft: { ...draft, isbn: '9780199279463' } })
    expect(has('meta-isbn')).toBe(true)
    wrapper.unmount()

    const pdf = mount(WorkMetadataEditor, { props: { workId: 'W-1', formKind: 'pdf', draft: { ...draft, doc_type: 'book' }, chrome } })
    expect(pdf.find('#meta-quote-permission').exists()).toBe(false)
    await pdf.setProps({ draft: { ...draft, doc_type: 'interview' } })
    expect(pdf.find('#meta-quote-permission').exists()).toBe(true)
    pdf.unmount()
  })

  it('asks of an archive document where it lies, and keeps what a filled field holds in view', async () => {
    const chrome: WorkMetadataChrome = { fieldError: null, groups: { bib: group(['archive_box'], '') } }
    const draft = { ...blankWorkMetaDraft(), doc_type: 'book' }
    const wrapper = mount(WorkMetadataEditor, { props: { workId: 'W-1', formKind: 'pictures', draft, chrome } })
    const has = (id: string) => wrapper.find(`#${id}`).exists()
    const place = ['meta-archive-name', 'meta-archive-collection', 'meta-archive-box', 'meta-archive-folder']
    expect(place.filter(has)).toEqual([])
    await wrapper.setProps({ draft: { ...draft, doc_type: 'archival' } })
    expect(place.filter(has)).toEqual(place)
    expect(wrapper.get('label[for="meta-date"]').text()).toBe('Date of the document')
    expect(['meta-publisher', 'meta-journal', 'meta-isbn'].filter(has)).toEqual([])
    await wrapper.get('#meta-archive-box').setValue('4')
    expect(wrapper.emitted('updateField')).toEqual([['archive_box', '4']])
    await wrapper.setProps({ draft: { ...draft, archive_name: 'State Archive' } })
    expect(place.filter(has)).toEqual(place)
  })

  it('offers the languages by name', async () => {
    vi.stubGlobal('PRKS_WORK_LANGUAGES', ['de', 'sr', 'grc'])
    const wrapper = mount(WorkMetadataEditor, {
      props: {
        workId: 'W-1', formKind: 'pdf', draft: { ...blankWorkMetaDraft(), language: 'de' },
        chrome: { fieldError: null, groups: { identity: group([], ''), status: group([], ''), bib: group(['language'], '') } },
      },
    })
    const select = wrapper.get<HTMLSelectElement>('#meta-language')
    expect(select.element.value).toBe('de')
    expect(select.findAll('option').map((option) => option.text())).toEqual(['Not set: Look up follows the app', 'Ancient Greek', 'German', 'Serbian'])
    await select.setValue('sr')
    expect(wrapper.emitted('updateField')).toEqual([['language', 'sr']])
    vi.unstubAllGlobals()
  })

  it('edits a book in a player as a publication, with the address of the item', () => {
    const fields = workMetaGroupFields('bib', 'reader')
    const wrapper = mount(WorkMetadataEditor, {
      props: {
        workId: 'W-1', formKind: 'reader', draft: { ...blankWorkMetaDraft(), doc_type: 'book', copy_kind: 'paper' },
        chrome: { fieldError: null, groups: { identity: group(['title', 'doc_type'], ''), status: group([], ''), source: group(['source_url'], ''), bib: group(fields, '') } },
      },
    })
    expect(wrapper.get('#meta-doc-type-trigger').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-prks-role="work-source-editor"]').text()).not.toContain('video')
    expect(wrapper.findAll('[data-prks-role="work-bib-editor"] [data-prks-work-field]').map((one) => one.attributes('data-prks-work-field')).sort())
      .toEqual(fields.filter((field) => field !== 'quote_permission' && !field.startsWith('archive_')).sort())
    expect(fields).toContain('publisher')
    expect(fields).not.toContain('source_url')
    wrapper.unmount()
  })

  it('asks for the publication of a video by its document type', async () => {
    const fields = workMetaGroupFields('bib', 'video')
    const draft = { ...blankWorkMetaDraft(), doc_type: 'online' }
    const wrapper = mount(WorkMetadataEditor, {
      props: {
        workId: 'W-1', formKind: 'video', draft, baseline: { ...draft },
        chrome: { fieldError: null, groups: { identity: group(['title', 'doc_type'], ''), status: group([], ''), source: group(['source_url'], ''), bib: group(fields, '') } },
      },
    })
    const shown = () => wrapper.findAll('[data-prks-role="work-bib-editor"] [data-prks-work-field]').map((one) => one.attributes('data-prks-work-field'))
    expect(shown()).toEqual(['author_text', 'year', 'published_date', 'my_summary', 'citation_style'])
    await wrapper.setProps({ draft: { ...draft, doc_type: 'lecture' } })
    expect(shown()).toEqual(expect.arrayContaining(['published_date', 'publisher', 'location', 'language', 'abstract']))
    expect(shown()).not.toContain('source_url')
    await wrapper.get('#meta-location').setValue('Kotor')
    expect(wrapper.emitted('updateField')).toEqual([['location', 'Kotor']])
    await wrapper.setProps({ draft: { ...draft, doc_type: 'archival' } })
    expect(shown()).toEqual(expect.arrayContaining(['published_date', 'archive_name', 'archive_collection', 'archive_box', 'archive_folder']))
    // Online again, it hides nothing that is filled.
    await wrapper.setProps({ draft: { ...draft, archive_name: 'City archive' } })
    expect(shown()).toContain('archive_name')
    wrapper.unmount()
  })

  it('jumps between decisions in panel order and pairs each value with the right operation', async () => {
    const choose = vi.fn()
    const chooseSource = vi.fn()
    vi.stubGlobal('prksResolveWorkMetadataFieldConflict', choose)
    vi.stubGlobal('prksResolveWorkSourceConflict', chooseSource)
    const scroll = vi.fn()
    const names = ['identity', 'status', 'source', 'bib']
    const fields = ['title', 'status', 'source_url', 'doi']
    const groups = Object.fromEntries(names.map((name, i) => [name, {
      ...group([fields[i]], fields[i]),
      conflicts: [{
        opId: name, group: name, field: fields[i], text: 'Fallback',
        comparison: name === 'bib'
          ? { field: 'DOI', local: '10.1/a.014', server: '10.1/a.041' }
          : { field: fields[i], local: '<img>', server: '' },
        actions: [{ label: 'Use server', apply: false }, { label: 'Apply mine', apply: true }],
      }],
    }]))
    const wrapper = mount(WorkMetadataEditor, {
      attachTo: document.body,
      props: { workId: 'W-1', formKind: 'video', draft: blankWorkMetaDraft(), chrome: { groups, fieldError: null } },
    })
    try {
      const jump = wrapper.get('button[aria-label*="next conflict"]')
      expect(jump.text()).toBe('4')
      const decisions = wrapper.findAll<HTMLElement>('[data-work-decision]')
      expect(decisions).toHaveLength(4)
      const calls = () => choose.mock.calls.length + chooseSource.mock.calls.length
      for (const [index, decision] of decisions.entries()) {
        decision.element.scrollIntoView = scroll
        await jump.trigger('click')
        expect(calls()).toBe(index * 2)
        expect(document.activeElement).toBe(decision.element)
        if (names[index] === 'source') expect(decision.text().match(/Preview/g)).toHaveLength(2)
        const [local, server] = decision.findAll('[role=group]')
        if (names[index] === 'bib') {
          expect(local.get('bdi').text()).toBe('10.1/a.014')
          expect(local.get('strong').text()).toBe('014')
          expect(server.get('strong').text()).toBe('041')
        } else {
          expect(local.text()).toContain('<img>')
          expect(local.find('img').exists()).toBe(false)
          expect(server.text()).toContain('Empty')
        }
        for (const [side, apply] of [[local, true], [server, false]] as const) {
          await side.get('button').trigger('click')
          expect(calls()).toBe(index * 2 + (apply ? 1 : 2))
          const name = names[index]
          if (name === 'source') expect(chooseSource).toHaveBeenLastCalledWith(name, apply)
          else expect(choose).toHaveBeenLastCalledWith(name, apply, name)
        }
      }
      await jump.trigger('click')
      expect(document.activeElement).toBe(decisions[0].element)
      expect(scroll).toHaveBeenCalledTimes(5)
      expect(calls()).toBe(8)
      decisions[1].get('button').element.focus()
      await jump.trigger('click')
      expect(document.activeElement).toBe(decisions[2].element)
      await wrapper.setProps({ chrome: { groups: { ...groups, source: group([], '') }, fieldError: null } })
      await jump.trigger('click')
      expect(document.activeElement).toBe(decisions[3].element)
      expect(calls()).toBe(8)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('keeps refusal text and the single allowed discard action intact', () => {
    const bib = {
      ...group(['doi'], 'doi'),
      conflicts: [{
        opId: 'refused', field: 'doi', group: 'bib', text: 'No longer available',
        actions: [{ label: 'Discard my value', apply: false }],
      }],
    }
    const wrapper = mount(WorkMetadataEditor, {
      props: { workId: 'W-1', formKind: 'pdf', draft: blankWorkMetaDraft(), chrome: { groups: { bib }, fieldError: null } },
    })
    const refusal = wrapper.get('[data-prks-work-field-conflict="doi"]')
    expect(refusal.text()).toContain('No longer available')
    expect(refusal.findAll('button').map(button => button.text())).toEqual(['Discard my value'])
    wrapper.unmount()
  })

  it('keeps publication inputs mounted and opens them for a conflict on one of them', async () => {
    const chrome: WorkMetadataChrome = { groups: {}, fieldError: null }
    const wrapper = mount(WorkMetadataEditor, {
      props: { workId: 'W-1', formKind: 'pdf', draft: blankWorkMetaDraft(), chrome },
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

  it('takes no line break in the title, but lets Enter confirm composed text', () => {
    const wrapper = mount(WorkMetadataEditor, {
      props: { workId: 'W-1', formKind: 'pdf', draft: blankWorkMetaDraft(), chrome: { groups: {}, fieldError: null } },
    })
    const enter = (isComposing: boolean) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', isComposing, bubbles: true, cancelable: true })
      wrapper.get('#meta-title').element.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(enter(false)).toBe(true)
    expect(enter(true)).toBe(false)
    wrapper.unmount()
  })

  it('has one control for every field', () => {
    const wrapper = mount(WorkMetadataEditor, {
      props: { workId: 'W-1', formKind: 'pdf', draft: onPaper(), chrome: { groups: {}, fieldError: null } },
    })
    const fields = wrapper.findAll('[data-prks-work-field]').map((control) => control.attributes('data-prks-work-field'))
    expect(fields.sort()).toEqual(Object.keys(blankWorkMetaDraft()).sort())
    wrapper.unmount()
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
        props: { workId: 'W-1', formKind: 'pdf', draft: onPaper(), chrome },
      })
      const inputs = wrapper.findAll('input[data-prks-work-field]:not([type=hidden]), textarea[data-prks-work-field]')
      if (inputs.some((input) => input.attributes('data-prks-work-field') === held)) checked.push(held)
      for (const input of inputs) {
        const field = input.attributes('data-prks-work-field')
        expect(input.attributes('disabled') !== undefined, `${field} while ${held} is held`).toBe(field === held)
      }
      wrapper.unmount()
    }
    expect(checked).toEqual(expect.arrayContaining(['publisher', 'location', 'doi', 'journal', 'thumb_page', 'copy_kind', 'copy_place', 'borrowed_until']))
  })

  it('drops the place and the date with the paper copy', async () => {
    const wrapper = mount(WorkMetadataEditor, {
      props: { workId: 'W-1', formKind: 'pdf', draft: { ...onPaper(), copy_place: 'Home', borrowed_until: '12/01/2027' }, chrome: { groups: { bib: group(workMetaGroupFields('bib', 'pdf'), '') }, fieldError: null } },
    })
    await wrapper.get('#meta-copy-kind').setValue(false)
    expect(wrapper.emitted('updateField')).toEqual([['copy_kind', ''], ['copy_place', ''], ['borrowed_until', '']])
    wrapper.unmount()
  })
})
