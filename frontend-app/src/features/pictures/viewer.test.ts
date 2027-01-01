import { expect, it, vi } from 'vitest'
import { pictureView } from './viewer'

const TURN = Math.PI / 4
const viewport = {
  imageToViewportCoordinates: (point: { x: number; y: number }) => point,
  pixelFromPoint: ({ x, y }: { x: number; y: number }) => ({ x: x * Math.cos(TURN) - y * Math.sin(TURN), y: x * Math.sin(TURN) + y * Math.cos(TURN) }),
  getZoom: () => 1, zoomTo: vi.fn(), panTo: vi.fn(), applyConstraints: vi.fn(),
}
const library = Object.assign(() => ({ viewport, addHandler: () => {}, open: () => {} }), { Point: class { constructor(readonly x: number, readonly y: number) {} } })

it('shows a whole part of a picture that lies askew', async () => {
  const host = document.createElement('div')
  Object.defineProperties(host, { clientWidth: { value: 300 }, clientHeight: { value: 600 } })
  vi.stubGlobal('OpenSeadragon', library)
  vi.spyOn(document.head, 'appendChild').mockImplementation((script) => {
    (script as unknown as HTMLScriptElement).onload!(new Event('load'))
    return script
  })
  const view = await pictureView(host, { zoomed() {}, failed() {}, placed() {}, draws: () => false, pressed() {}, dragged() {}, released() {}, pinched() {}, clicked() {} })
  view.open('A', { width: 400, height: 400, tile: 512, tile_height: 512, scales: [1], frames: 1, place: 'none', has_copy: false, atLibrary: null } as never, 0)
  view.show({ left: 0, top: 0, right: 1, bottom: 1 })
  const wide = 400 * Math.SQRT2
  expect(viewport.zoomTo.mock.lastCall![0]).toBeCloseTo(0.8 * 300 / wide)
})
