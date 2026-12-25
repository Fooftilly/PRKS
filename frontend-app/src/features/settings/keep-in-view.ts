/** Keep `target` in view while content above it in `panel` loads. It stops once focus leaves
 * `target` or the user scrolls the Settings content. */
export function keepInView(target: HTMLElement, panel: HTMLElement | null, block: ScrollLogicalPosition): void {
  const align = () => target.scrollIntoView?.({ block, inline: 'nearest' })
  align()
  const pane = document.getElementById('prks-settings-content')
  if (!pane || !panel || typeof ResizeObserver !== 'function') return
  let position = pane.scrollTop
  const observer = new ResizeObserver(() => {
    if (document.activeElement !== target || pane.scrollTop !== position) {
      observer.disconnect()
      return
    }
    align()
    position = pane.scrollTop
  })
  observer.observe(panel)
  target.addEventListener('blur', () => observer.disconnect(), { once: true })
}
