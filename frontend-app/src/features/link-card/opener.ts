import { LINK_SELECTOR } from './records'

const HOVER_MS = 400
/** Long enough to move the pointer from the link into the card. */
const LEAVE_MS = 250
const PRESS_MS = 500
const PRESS_MOVE_PX = 10
/** A browser sends the click of a press some time after its end. */
const CLICK_MS = 500

export interface OpenedLink {
  link: HTMLElement
  /** The part of the link that the pointer is on; a link can go over two lines. */
  fragment: number
  keyboard: boolean
}

export interface OpenerHost {
  open(opened: OpenedLink): void
  close(): void
  /** The link whose card is open, or will open when its record is read. */
  shown(): HTMLElement | null
  card(): HTMLElement | null
}

const linkAt = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>(LINK_SELECTOR) : null

function fragmentAt(link: HTMLElement, x: number, y: number): number {
  const at = Array.from(link.getClientRects()).findIndex((box) =>
    x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)
  return Math.max(at, 0)
}

/**
 * Opens the card of a link after the mouse rests on it, after a long press, and with Space.
 * It listens on the window: the workspace takes clicks on links at the document, and the previews make
 * their links again with each change of the text.
 */
export function watchLinks(host: OpenerHost): () => void {
  let opening: ReturnType<typeof setTimeout> | undefined
  let closing: ReturnType<typeof setTimeout> | undefined
  let waiting: HTMLElement | null = null
  let press: { link: HTMLElement; x: number; y: number; timer: ReturnType<typeof setTimeout>; opened: boolean } | null = null

  const stopOpening = () => {
    clearTimeout(opening)
    waiting = null
  }
  const stopClosing = () => {
    clearTimeout(closing)
    closing = undefined
  }

  function onPointerOver(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return
    const link = linkAt(event.target)
    const inCard = event.target instanceof Node && !!host.card()?.contains(event.target)
    if (inCard || (link && link === host.shown())) stopClosing()
    else if (host.shown() && closing === undefined) {
      closing = setTimeout(() => {
        closing = undefined
        host.close()
      }, LEAVE_MS)
    }
    if (link === waiting) return
    stopOpening()
    if (!link || link === host.shown() || event.buttons) return
    waiting = link
    const { clientX, clientY } = event
    opening = setTimeout(() => {
      waiting = null
      stopClosing()
      if (link.isConnected) host.open({ link, fragment: fragmentAt(link, clientX, clientY), keyboard: false })
    }, HOVER_MS)
  }

  function onPointerDown(event: PointerEvent): void {
    stopOpening()
    endPress()
    if (host.shown() && !host.card()) host.close()
    const link = event.pointerType === 'mouse' ? null : linkAt(event.target)
    if (!link || !event.isPrimary) return
    const { clientX: x, clientY: y } = event
    const timer = setTimeout(() => {
      if (!press || !link.isConnected) return
      press.opened = true
      host.open({ link, fragment: fragmentAt(link, x, y), keyboard: false })
    }, PRESS_MS)
    press = { link, x, y, timer, opened: false }
  }

  function endPress(): void {
    clearTimeout(press?.timer)
    press = null
  }

  function onPointerMove(event: PointerEvent): void {
    if (press && !press.opened && Math.hypot(event.clientX - press.x, event.clientY - press.y) > PRESS_MOVE_PX) endPress()
  }

  function onPointerCancel(): void {
    if (!press?.opened) endPress()
  }

  function onPointerUp(): void {
    if (!press) return
    if (!press.opened) endPress()
    else press.timer = setTimeout(endPress, CLICK_MS)
  }

  /** A long press shows the card, so it neither follows the link nor opens the menu of the browser. */
  function onAfterPress(event: Event): void {
    if (!press || (event.type === 'click' && !press.opened)) return
    if (linkAt(event.target) !== press.link) return
    event.preventDefault()
    event.stopPropagation()
  }

  function onKeyDown(event: KeyboardEvent): void {
    stopOpening()
    if (event.key === 'Escape' && host.shown()) {
      event.preventDefault()
      event.stopPropagation()
      host.close()
      return
    }
    const link = event.target instanceof HTMLElement && event.target.matches(LINK_SELECTOR) ? event.target : null
    if (!link || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    // What leads nowhere is a button, and a button also answers to Enter.
    if (event.key !== ' ' && !(event.key === 'Enter' && !link.hasAttribute('href'))) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) host.open({ link, fragment: 0, keyboard: true })
  }

  const listeners: [string, (event: never) => void][] = [
    ['pointerover', onPointerOver], ['pointerdown', onPointerDown], ['pointermove', onPointerMove],
    ['pointerup', onPointerUp], ['pointercancel', onPointerCancel],
    ['click', onAfterPress], ['contextmenu', onAfterPress], ['keydown', onKeyDown],
  ]
  for (const [type, listener] of listeners) window.addEventListener(type, listener as EventListener, true)
  return () => {
    stopOpening()
    stopClosing()
    endPress()
    for (const [type, listener] of listeners) window.removeEventListener(type, listener as EventListener, true)
  }
}
