const GAP = 8

function scrollParent(el: HTMLElement): HTMLElement {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if (/(auto|scroll|overlay)/.test(overflowY) && node.scrollHeight > node.clientHeight) return node
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement
}

/**
 * Scroll a newly focused field clear of the sticky action bar marked
 * `data-prks-sticky-actions` inside the listening element. The browser does not
 * scroll a field it already counts as visible, even when the opaque bar covers it.
 */
export function revealAboveStickyActions(event: FocusEvent): void {
  const root = event.currentTarget
  const field = event.target
  if (!(root instanceof HTMLElement) || !(field instanceof HTMLElement)) return
  // A pointer press on a button does not match :focus-visible; scrolling it now moves it before
  // the release, so the click never fires. Text fields match it on any focus.
  if (!field.matches(':focus-visible')) return
  const bar = root.querySelector<HTMLElement>('[data-prks-sticky-actions]')
  // Controls after the bar scroll normally; moving them on pointer focus loses the click.
  if (!bar || !(bar.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_PRECEDING)) return
  const barTop = bar.getBoundingClientRect().top
  const { top, bottom } = field.getBoundingClientRect()
  if (bottom + GAP <= barTop) return
  const scroller = scrollParent(bar)
  const viewTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top
  const by = Math.min(bottom + GAP - barTop, top - viewTop - GAP)
  if (by > 0) scroller.scrollBy({ top: by })
}
