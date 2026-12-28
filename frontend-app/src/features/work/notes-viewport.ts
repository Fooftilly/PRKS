import { onBeforeUnmount, ref, type Ref } from 'vue'

interface Frame {
  width: number
  height: number
}

// The note editor and its Find field open the software keyboard.
const TYPING = 'textarea, [contenteditable="true"], input[type="search"], [data-notes-replace]'

export function keyboardFrame(start: Frame, layout: Frame, viewport: VisualViewport | null) {
  // Zoom and orientation changes also shrink the visible area. Neither
  // should switch a reader into a different layout.
  if (viewport && Math.abs(viewport.scale - 1) > 0.02) return null
  const height = Math.min(layout.height, viewport?.height ?? layout.height)
  const baseline = layout.width === start.width ? Math.max(start.height, layout.height) : layout.height
  if (height <= 0 || baseline - height < 120) return null
  return { top: Math.max(0, viewport?.offsetTop ?? 0), height }
}

export function useNotesViewport(pane: Ref<HTMLElement | null>) {
  const frame = ref<ReturnType<typeof keyboardFrame>>(null)
  let start: Frame | null = null
  let pending = 0

  function measure() {
    return { width: window.innerWidth, height: window.innerHeight }
  }

  function stop() {
    if (!start) return
    start = null
    window.removeEventListener('resize', schedule)
    window.visualViewport?.removeEventListener('resize', schedule)
    window.visualViewport?.removeEventListener('scroll', schedule)
    window.cancelAnimationFrame(pending)
    pending = 0
    frame.value = null
  }

  function sync() {
    pending = 0
    if (!start) return
    if (!pane.value?.isConnected || !pane.value.contains(document.activeElement)) {
      stop()
      return
    }
    const layout = measure()
    // A rotation can arrive with the keyboard already open. Learn the full
    // layout height on dismissal even when the editor never loses focus.
    if (Math.abs((window.visualViewport?.scale ?? 1) - 1) <= 0.02 &&
        (layout.width !== start.width || layout.height > start.height)) start = layout
    const next = keyboardFrame(start, layout, window.visualViewport)
    if (next?.height !== frame.value?.height || next?.top !== frame.value?.top) frame.value = next
  }

  function schedule() {
    if (start && !pending) pending = window.requestAnimationFrame(sync)
  }

  function focusEditor(event: FocusEvent) {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(TYPING)) return
    // A touch laptop driven by a mouse only gets shorter windows, never an on-screen keyboard.
    if (!window.matchMedia?.('(pointer: coarse)').matches || start) return
    start = measure()
    window.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    schedule()
  }

  function dismiss() {
    const active = document.activeElement
    if (active instanceof HTMLElement && pane.value?.contains(active) &&
        active.matches(TYPING)) active.blur()
    stop()
  }

  onBeforeUnmount(stop)
  return { frame, focusEditor, schedule, dismiss }
}
