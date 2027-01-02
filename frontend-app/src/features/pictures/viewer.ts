/**
 * The picture viewer: OpenSeadragon (`frontend/vendor/openseadragon/`) with
 * the tiles of PRKS. It gets only the tiles of what is on the screen, so a
 * scan of 100 megapixels opens like a small photo.
 */
import { pictureTileUrl, type PageTurn, type ShownPicture } from '../../api/pictures'
import { animationsReduced } from '../../motion'
import { inPicture, screenBox, type Box, type Matrix, type Point } from './region-shape'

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
  panTo(center: Point, immediately?: boolean): void
  imageToViewportCoordinates(point: Point): Point
  pixelFromPoint(point: Point, current?: boolean): Point
}
interface ViewerEvent {
  preventDefaultAction?: boolean
  message?: string
  maxReached?: boolean
  position?: Point
  quick?: boolean
}
interface OsdViewer {
  viewport: Viewport | null
  open(source: unknown): void
  close(): void
  destroy(): void
  addHandler(name: string, run: (event: ViewerEvent) => void): void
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

/** 1 is the full size of the picture. */
export const MOST_ZOOM = 8

export interface PictureView {
  open(assetId: string, size: ShownPicture, turn: PageTurn): void
  /** Shows nothing until the next picture opens. */
  clear(): void
  turn(to: PageTurn): void
  zoomBy(factor: number): void
  /** One pixel of the picture on one pixel of the page. */
  fullSize(): void
  fit(): void
  /** Moves by a part of the visible area. */
  move(across: number, down: number): void
  /** Moves and zooms so that a part of the picture stands in the middle. `box` has parts of its width and height. */
  show(box: Box): void
  /** Fills the pane with a part of the picture, and does so again when the pane gets another size. `still`: at once. */
  fill(box: Box, still?: boolean): void
  /** Puts the picture where `matrix` says, at once. */
  follow(matrix: Matrix): void
  destroy(): void
}

export interface PictureViewEvents {
  /** 1 is the full size of the picture. */
  zoomed(ratio: number): void
  /** Parts of the picture did not come. */
  failed(): void
  /** Where the picture stands now, in pixels of the host. */
  placed(matrix: Matrix): void
  /** Whether a drag draws, instead of moving the picture. The points are pixels of the host. */
  draws(): boolean
  pressed(point: Point): void
  dragged(point: Point): void
  released(): void
  /** Two fingers zoom: what they drew before is nothing. */
  pinched(): void
  /** A click that moved nothing. */
  clicked(point: Point): void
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
    maxZoomPixelRatio: MOST_ZOOM,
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
  const WHOLE: Box = { left: 0, top: 0, right: 1, bottom: 1 }
  /** What stays in the pane when that gets another size. Null after the user moved the picture. */
  let kept: Box | null = WHOLE
  let shown = { width: 1, height: 1 }
  const at = (viewport: Viewport, x: number, y: number) =>
    viewport.pixelFromPoint(viewport.imageToViewportCoordinates(new osd.Point(x * shown.width, y * shown.height)), true)
  let matrix: Matrix | null = null
  /** The viewport is that of the picture, not of the one before. */
  let opened = false
  const matrixOf = (port: Viewport): Matrix => {
    const [start, right, down] = [at(port, 0, 0), at(port, 1, 0), at(port, 0, 1)]
    return { a: right.x - start.x, b: right.y - start.y, c: down.x - start.x, d: down.y - start.y, e: start.x, f: start.y }
  }
  const place = () => {
    const port = viewer.viewport
    if (!port || !opened) return
    const next = matrixOf(port)
    if (matrix && (Object.keys(next) as (keyof Matrix)[]).every((name) => next[name] === matrix![name])) return
    matrix = next
    on.placed(next)
  }
  /** Moves and zooms, where `zoom` tells the factor from how wide and high the part is on the screen now. */
  const go = (box: Box, zoom: (wide: number, high: number) => number, still = false) => {
    const viewport = viewer.viewport
    if (!viewport) return
    const { left, top, right, bottom } = box
    const now = screenBox(matrixOf(viewport), { shape: 'rect', points: [left, top, right, bottom] })
    const factor = zoom(now.right - now.left, now.bottom - now.top)
    viewport.panTo(viewport.imageToViewportCoordinates(new osd.Point((left + right) / 2 * shown.width, (top + bottom) / 2 * shown.height)), still)
    viewport.zoomTo(viewport.getZoom(true) * factor, undefined, still)
    viewport.applyConstraints(still)
  }
  const fill = (box: Box, still = false) => {
    if (box === WHOLE) viewer.viewport?.goHome(still)
    else go(box, (wide, high) => Math.min(host.clientWidth / wide, host.clientHeight / high), still)
  }
  const tell = () => {
    const port = viewer.viewport
    if (port) on.zoomed(port.viewportToImageZoom(port.getZoom(true)))
    place()
  }
  // The pane has its own keys, which it tells to the user.
  viewer.addHandler('canvas-key', (event) => { event.preventDefaultAction = true })
  viewer.addHandler('open', () => {
    opened = true
    viewer.viewport?.setRotation(turned, true)
    kept = WHOLE
    viewer.viewport?.goHome(true)
    tell()
  })
  viewer.addHandler('animation', tell)
  viewer.addHandler('update-viewport', place)
  viewer.addHandler('canvas-press', ({ position }) => { if (on.draws()) on.pressed(position!) })
  viewer.addHandler('canvas-drag', (event) => {
    if (!on.draws()) return
    event.preventDefaultAction = true
    on.dragged(event.position!)
  })
  for (const own of ['canvas-drag-end', 'canvas-double-click']) {
    viewer.addHandler(own, (event) => { if (on.draws()) event.preventDefaultAction = true })
  }
  viewer.addHandler('canvas-release', () => { if (on.draws()) on.released() })
  viewer.addHandler('canvas-pinch', () => on.pinched())
  viewer.addHandler('canvas-click', ({ position, quick }) => { if (quick && !on.draws()) on.clicked(position!) })
  for (const own of ['canvas-drag', 'canvas-scroll', 'canvas-pinch', 'canvas-double-click']) viewer.addHandler(own, (event) => { if (!event.preventDefaultAction) kept = null })
  // The viewport takes the new size after this event.
  viewer.addHandler('resize', () => {
    requestAnimationFrame(() => {
      if (kept) fill(kept, true)
      tell()
    })
  })
  // Another page ends the requests of the one before.
  viewer.addHandler('tile-load-failed', ({ message, maxReached }) => { if (maxReached && message !== 'Image load aborted.') on.failed() })
  const port = (run: (viewport: Viewport) => void) => { if (viewer.viewport) run(viewer.viewport) }
  return {
    open(assetId, { width, height, tile, tile_height: tileHeight, scales, atLibrary }, turn) {
      turned = turn
      shown = { width, height }
      opened = false
      matrix = null
      viewer.open({
        width, height, tileWidth: tile, tileHeight, tileOverlap: 0, minLevel: 0, maxLevel: scales.length - 1,
        // Its level 0 is the smallest copy, that of PRKS the full size.
        getLevelScale: (level: number) => 1 / scales[scales.length - 1 - level]!,
        getTileUrl: (level: number, column: number, row: number) => pictureTileUrl(assetId, scales.length - 1 - level, column, row, atLibrary),
      })
    },
    clear() { viewer.close() },
    turn(to) {
      turned = to
      kept = WHOLE
      port((viewport) => {
        viewport.setRotation(to, true)
        viewport.goHome(true)
        tell()
      })
    },
    zoomBy(factor) {
      kept = null
      port((viewport) => {
        viewport.zoomTo(viewport.getZoom() * factor)
        viewport.applyConstraints()
      })
    },
    fullSize() {
      kept = null
      port((viewport) => { viewport.zoomTo(viewport.imageToViewportZoom(1)) })
    },
    fit() {
      kept = WHOLE
      port((viewport) => { viewport.goHome() })
    },
    move(across, down) {
      kept = null
      port((viewport) => {
        viewport.panBy(viewport.deltaPointsFromPixels(new osd.Point(across * host.clientWidth, down * host.clientHeight)))
        viewport.applyConstraints()
      })
    },
    show(box) {
      kept = null
      go(box, (wide, high) => {
        // As large as it is when it can be read so: between a quarter and four fifths of the pane.
        const most = Math.min(0.8 * host.clientWidth / wide, 0.8 * host.clientHeight / high)
        return most < 1 ? most : Math.max(1, most * 0.3)
      })
    },
    fill(box, still) {
      kept = box.left <= 0 && box.top <= 0 && box.right >= 1 && box.bottom >= 1 ? WHOLE : box
      fill(kept, still)
    },
    follow(there) {
      port((viewport) => {
        kept = null
        const { x, y } = inPicture(there, { x: host.clientWidth / 2, y: host.clientHeight / 2 })
        viewport.setRotation(Math.atan2(there.b, there.a) * 180 / Math.PI, true)
        viewport.zoomTo(Math.hypot(there.a, there.b) / host.clientWidth, undefined, true)
        viewport.panTo(viewport.imageToViewportCoordinates(new osd.Point(x * shown.width, y * shown.height)), true)
      })
    },
    destroy() { viewer.destroy() },
  }
}
