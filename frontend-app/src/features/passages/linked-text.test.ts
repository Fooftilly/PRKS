import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import { LinkedText, registerPdfLinks } from './linked-text'

it('makes a link of a place in a PDF and leaves the rest as text', () => {
  const page = mount(LinkedText, { props: { text: '“<b>One</b>”\n([[pdf:a-1|Chalmers 1995, p. 4]]) [[Two]]' } })
  expect(page.text()).toBe('“<b>One</b>”\n(Chalmers 1995, p. 4) [[Two]]')
  expect(page.findAll('a')).toHaveLength(1)
  expect(page.find('b').exists()).toBe(false)
  expect(page.find('a').attributes('data-pdf-ann-id')).toBe('a-1')
})

it('names a link that has no words of its own', () => {
  window.prksDefaultLabelForPdfAnnId = (id) => `Highlight ${id}`
  const page = mount(LinkedText, { props: { text: '[[pdf:a-1]] [[pdf:a-2|]]' } })
  expect(page.findAll('a').map((link) => link.text())).toEqual(['Highlight a-1', 'Highlight a-2'])
  delete window.prksDefaultLabelForPdfAnnId
  expect(mount(LinkedText, { props: { text: '[[pdf:a-1]]' } }).get('a').text()).toBe('a-1')
})

it('follows a link in the pane that has it, but not in the notes of a file', () => {
  const pane = { tabId: 'main' }
  window.prksContextFromElement = () => pane
  window.prksWorkspaceNavigationIntent = () => 'background'
  window.prksJumpToPdfAnnotationFromNotes = vi.fn(async () => undefined)
  window.prksOpenPassageFromNotes = vi.fn(async () => undefined)
  registerPdfLinks(document)
  document.body.innerHTML = '<a class="wiki-link-pdf-ann" data-pdf-ann-id="a"></a><a class="wiki-link-pdf-ann" data-passage-id="PS-1"></a>'
    + '<div class="work-notes-editor-wrap"><a class="wiki-link-pdf-ann" data-pdf-ann-id="b"></a></div>'
  document.querySelectorAll('a').forEach((link) => link.click())
  expect(window.prksJumpToPdfAnnotationFromNotes).toHaveBeenCalledExactlyOnceWith('a', pane, 'background')
  expect(window.prksOpenPassageFromNotes).toHaveBeenCalledExactlyOnceWith('PS-1', pane, 'background')
})
