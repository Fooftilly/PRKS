/** Move focus to a section target without scrolling it. */
export function focusSection(target: HTMLElement | null | undefined): HTMLElement | null {
  if (!target) return null
  target.tabIndex = -1
  target.dataset.prksSectionTarget = ''
  target.focus({ preventScroll: true })
  return target
}

/** Focus a section target and bring its start into view. */
export function jumpToSection(target: HTMLElement | null | undefined): void {
  focusSection(target)?.scrollIntoView?.({ block: 'start' })
}
