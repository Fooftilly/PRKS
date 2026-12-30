import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

const { exportCitations } = vi.hoisted(() => ({ exportCitations: vi.fn() }))
vi.mock('./export', () => ({ exportCitations }))
vi.mock('./styles', async (original) => ({ ...await original<typeof import('./styles')>(), loadImportedStyles: async () => {} }))

import { PrksApiError } from '../../api/http'
import WorkCiteButtons from './WorkCiteButtons.vue'

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers() })

const open = (workStyle = '') => mount(WorkCiteButtons, { props: { workId: 'W-1', workStyle } })

it('copies the citation in the style of the file, and says so for a moment', async () => {
  vi.useFakeTimers()
  const panel = open('ieee')
  await panel.get('[data-prks-cite=formatted]').trigger('click')
  await flushPromises()
  expect(exportCitations).toHaveBeenCalledWith(['W-1'], 'formatted', expect.any(Function))
  expect(exportCitations.mock.lastCall![2]()).toBe('ieee')
  expect(panel.get('[data-prks-cite=formatted]').text()).toBe('Copied')
  expect(panel.get('[data-prks-cite=bibtex]').text()).toBe('BibTeX')
  expect(panel.get('[role=status]').text()).toBe('Copied')
  await vi.advanceTimersByTimeAsync(3000)
  expect(panel.get('[data-prks-cite=formatted]').text()).toBe('Citation')
})

it('says why nothing was copied', async () => {
  const panel = open()
  exportCitations.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  await panel.get('[data-prks-cite=bibtex]').trigger('click')
  await flushPromises()
  expect(panel.text()).toContain('It needs a connection')
  exportCitations.mockRejectedValueOnce(new PrksApiError('Gone', 404, 'not_found'))
  await panel.get('[data-prks-cite=bibtex]').trigger('click')
  await flushPromises()
  expect(panel.text()).not.toContain('Copied')
  exportCitations.mockResolvedValueOnce({})
  await panel.get('[data-prks-cite=bibtex]').trigger('click')
  await flushPromises()
  expect(panel.text()).not.toContain('It needs a connection')
})

it('shows no result of the file before', async () => {
  let finish = () => {}
  exportCitations.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
  const panel = open()
  await panel.get('[data-prks-cite=bibtex]').trigger('click')
  await panel.setProps({ workId: 'W-2' })
  finish()
  await flushPromises()
  expect(panel.text()).not.toContain('Copied')
})
