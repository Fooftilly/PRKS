import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'

/**
 * Positions one floating element against a reference.
 * Collision is flip and shift. This does not store application state.
 * Absolute positioning needs `floating` in a positioned `boundary`.
 */
export function bindFloatingPosition(
  reference: Element,
  floating: HTMLElement,
  boundary: Element,
): () => void {
  return autoUpdate(reference, floating, () => {
    void computePosition(reference, floating, {
      placement: 'top',
      strategy: 'absolute',
      middleware: [
        offset(8),
        flip({ boundary, padding: 8 }),
        shift({ boundary, padding: 8 }),
      ],
    }).then((position) => {
      floating.style.position = 'absolute'
      floating.style.left = `${position.x}px`
      floating.style.top = `${position.y}px`
    })
  })
}
