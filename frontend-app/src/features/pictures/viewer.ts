/**
 * The picture viewer: OpenSeadragon (`frontend/vendor/openseadragon/`) with
 * the tiles of PRKS. It gets only the tiles of what is on the screen, so a
 * scan of 100 megapixels opens like a small photo.
 */
import { pictureTileUrl, type PageTurn, type PictureSize } from '../../api/pictures'
import { animationsReduced } from '../../motion'

interface Point { x: number; y: number }
interface Viewport {
  getZoom(current?: boolean): number
  getHomeZoom(): number
  viewportToImageZoom(zoom: number): number
  imageToViewportZoom(zoom: number): number
  zoomTo(zoom: number, around?: Point, immediately?: boolean): void
  goHome(immediately?: boolean): void
  panBy(by: Point, immediately?: boolean): void
  deltaPointsFromPixels(by: Point, current?: boolean): Point
  setRotation(degrees: number, immediately?: boolean): void
  applyConstraints(immediately?: boolean): void
}
interface OsdViewer {
  viewport: Viewport | null
  open(source: unknown): void
  close(): void
  destroy(): void
  addHandler(name: string, run: (event: { preventDefaultAction?: boolean; message?: string; maxReached?: boolean }) => void): void
}
export interface PictureViewerLibrary {
  (options: Record<string, unknown>): OsdViewer
  Point: new (x: number, y: number) => Point
}

let library: Promise<PictureViewerLibrary> | null = null

function load(): Promise<PictureViewerLibrary> {
  library ??= new Promise<PictureViewerLibrary>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/vendor/openseadragon/openseadragon.min.js'
    script.onload = () => {
      if (window.OpenSeadragon) resolve(window.OpenSeadragon)
      else reject(new Error('The picture viewer did not load.'))
    }
    script.onerror = () => {
      script.remove()
      reject(new Error('The picture viewer could not be loaded.'))
    }
    document.head.appendChild(script)
  }).catch((error: unknown) => {
    library = null
    throw error
  })
  return library
}

export interface PictureView {
  open(assetId: string, size: PictureSize, turn: PageTurn): void
  /** Shows nothing until the next picture opens. */
  clear(): void
  turn(to: PageTurn): void
  zoomBy(factor: number): void
  /** One pixel of the picture on one pixel of the page. */
  fullSize(): void
  fit(): void
  /** Moves by a part of the visible area. */
  move(across: number, down: number): void
  destroy(): void
}

export interface PictureViewEvents {
  /** 1 is the full size of the picture. */
  zoomed(ratio: number): void
  /** Parts of the picture did not come. */
  failed(): void
}

export async function pictureView(host: HTMLElement, on: PictureViewEvents): Promise<PictureView> {
  const osd = await load()
  const still = animationsReduced.value
  const viewer = osd({
    element: host,
    drawer: 'canvas',
    showNavigationControl: false,
    animationTime: still ? 0 : 0.35,
    blendTime: still ? 0 : 0.1,
    maxZoomPixelRatio: 8,
    minZoomImageRatio: 0.8,
    visibilityRatio: 0.3,
    zoomPerScroll: 1.25,
    tileRetryMax: 2,
    tileRetryDelay: 1000,
    placeholderFillStyle: null,
    gestureSettingsMouse: { clickToZoom: false, dblClickToZoom: true },
    gestureSettingsPen: { clickToZoom: false, dblClickToZoom: true },
  })
  let turned: PageTurn = 0
  /** The whole picture is shown, and stays so when the pane gets another size. */
  let whole = true
  const tell = () => {
    const port = viewer.viewport
    if (port) on.zoomed(port.viewportToImageZoom(port.getZoom(true)))
  }
  // The pane has its own keys, which it tells to the user.
  viewer.addHandler('canvas-key', (event) => { event.preventDefaultAction = true })
  viewer.addHandler('open', () => {
    viewer.viewport?.setRotation(turned, true)
    whole = true
    viewer.viewport?.goHome(true)
    tell()
  })
  viewer.addHandler('animation', tell)
  for (const own of ['canvas-drag', 'canvas-scroll', 'canvas-pinch', 'canvas-double-click']) viewer.addHandler(own, () => { whole = false })
  // The viewport takes the new size after this event.
  viewer.addHandler('resize', () => {
    requestAnimationFrame(() => {
      if (whole) viewer.viewport?.goHome(true)
      tell()
    })
  })
  // Another page ends the requests of the one before.
  viewer.addHandler('tile-load-failed', ({ message, maxReached }) => { if (maxReached && message !== 'Image load aborted.') on.failed() })
  const port = (run: (viewport: Viewport) => void) => { if (viewer.viewport) run(viewer.viewport) }
  return {
    open(assetId, { width, height, tile, levels }, turn) {
      turned = turn
      viewer.open({
        width, height, tileSize: tile, tileOverlap: 0, minLevel: 0, maxLevel: levels - 1,
        // Its level 0 is the smallest copy, that of PRKS the full size.
        getTileUrl: (level: number, column: number, row: number) => pictureTileUrl(assetId, levels - 1 - level, column, row),
      })
    },
    clear() { viewer.close() },
    turn(to) {
      turned = to
      whole = true
      port((viewport) => {
        viewport.setRotation(to, true)
        viewport.goHome(true)
        tell()
      })
    },
    zoomBy(factor) {
      whole = false
      port((viewport) => {
        viewport.zoomTo(viewport.getZoom() * factor)
        viewport.applyConstraints()
      })
    },
    fullSize() {
      whole = false
      port((viewport) => { viewport.zoomTo(viewport.imageToViewportZoom(1)) })
    },
    fit() {
      whole = true
      port((viewport) => { viewport.goHome() })
    },
    move(across, down) {
      whole = false
      port((viewport) => {
        viewport.panBy(viewport.deltaPointsFromPixels(new osd.Point(across * host.clientWidth, down * host.clientHeight)))
        viewport.applyConstraints()
      })
    },
    destroy() { viewer.destroy() },
  }
}
