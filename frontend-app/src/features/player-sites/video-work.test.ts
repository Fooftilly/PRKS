import { expect, it } from 'vitest'
import type { AddedSite } from '../../domain/player-sites'
import { listedWork } from '../../components/work-lists'
import { takePlayerSites } from './sites'
import { isVideoWork } from './video-work'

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
