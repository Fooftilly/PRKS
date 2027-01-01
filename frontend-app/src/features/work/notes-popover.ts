import { computePosition, flip, offset, shift, size } from '@floating-ui/dom'

/**
 * Places an opened popover at its button in `within`: in a notes pane the tool, or at More
 * tools when the button is in that closed menu. False when it did not open.
 */
export async function placeNotesPopover(event: ToggleEvent, el: HTMLElement | null, tool: string, within = '.work-notes-pane'): Promise<boolean> {
  const buttons = el?.closest(within)?.querySelectorAll<HTMLElement>(`${tool}, .prks-notes-more`)
  const at = Array.from(buttons ?? []).find((button) => button.getClientRects().length > 0)
  if (event.newState !== 'open' || !at || !el) return false
  const position = await computePosition(at, el, {
    placement: 'bottom-end',
    strategy: 'fixed',
    middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 }), size({
      padding: 8,
      apply: ({ availableHeight }) => { el.style.maxHeight = `${availableHeight}px` },
    })],
  })
  el.style.left = `${position.x}px`
  el.style.top = `${position.y}px`
  return true
}
