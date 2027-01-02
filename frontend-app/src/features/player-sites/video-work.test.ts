import { expect, it, vi } from 'vitest'
import type { AddedSite } from '../../domain/player-sites'
import { listedWork } from '../../components/work-lists'
import { nextTick } from 'vue'
import { listPlayerSites } from '../../api/player-sites'
import { takePlayerSites } from './sites'
import { isVideoWork, watchVideoSites } from './video-work'

vi.mock('../../api/player-sites', { spy: true })

const site: AddedSite = {
  id: 'site-1', host: 'tube.example', playerHost: 'tube.example', pageForms: ['/w/{id}'], peertube: true, ownNetwork: false, enabled: true,
}
const entry = { id: 'W-1', title: 'Tides', source_url: 'https://tube.example/w/abc' }

it('counts an entry as a video while its site is on', () => {
  takePlayerSites({ off: [], added: [] })
  const listed = listedWork(entry, true)
  expect(listed.video).toBe(false)
  takePlayerSites({ off: [], added: [site] })
  expect(listed.video).toBe(true)
  expect(isVideoWork({ ...entry, source_url: 'https://tube.example/about' })).toBe(false)
  expect(isVideoWork({ ...entry, file_path: '/a.pdf' })).toBe(false)
  expect(isVideoWork({ ...entry, source_kind: 'video', source_url: '' })).toBe(true)
  expect(isVideoWork(null)).toBe(false)
  takePlayerSites({ off: [], added: [{ ...site, enabled: false }] })
  expect(listed.video).toBe(false)
})

it('follows the sites only while the card is on the page', async () => {
  vi.mocked(listPlayerSites).mockReturnValue(new Promise(() => {}))
  const card = document.body.appendChild(document.createElement('div'))
  const show = vi.fn()
  watchVideoSites(card, show)
  expect(show).toHaveBeenCalledTimes(1)
  takePlayerSites({ off: [], added: [site] })
  await nextTick()
  expect(show).toHaveBeenCalledTimes(2)
  card.remove()
  takePlayerSites({ off: [], added: [] })
  await nextTick()
  expect(show).toHaveBeenCalledTimes(2)
})
