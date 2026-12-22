import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectLink } from '../../api/projects'
import ProjectLinkItem from './ProjectLinkItem.vue'

function passageLink(id: string, quote: string): ProjectLink {
  return {
    id: 'RL-1', question_id: null, role: 'related', locator: '', note: '', revision: 0, created_at: '', updated_at: '',
    target: {
      type: 'passage', id, label: id, kind: null, project_id: null, project_title: null,
      passage: {
        title: id, quote, work_id: 'W-7', work_title: 'Prisms', asset_id: 'AS-1', asset_primary: true, asset_state: 'active',
        source_sha256: null, source_state: 'current', page_index_start: 4, page_index_end: 4,
        page_label_start: '3', page_label_end: '3',
      },
    },
  } as ProjectLink
}

describe('ProjectLinkItem', () => {
  afterEach(() => {
    delete window.prksCopyTextToClipboard
  })

  it('reports no copy of the previous Passage after the link moves to a correction', async () => {
    let finish: () => void = () => undefined
    window.prksCopyTextToClipboard = () => new Promise<void>((resolve) => { finish = resolve })
    const view = mount(ProjectLinkItem, { props: { link: passageLink('PS-A', 'the old text'), onQuestion: false } })
    await view.get('[data-prks-role="copy-quote"]').trigger('click')
    await view.setProps({ link: passageLink('PS-B', 'the corrected text') })
    finish()
    await flushPromises()
    expect(view.get('[aria-live="polite"]').text()).toBe('')
    expect(view.get('[data-prks-role="copy-quote"]').attributes('aria-label')).toBe('Copy quote from PS-B')
  })
})
