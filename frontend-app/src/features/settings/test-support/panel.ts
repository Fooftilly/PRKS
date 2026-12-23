import { onTestFinished } from 'vitest'

/** Mount host shaped like a Settings category panel. Retry focus never leaves
 * the tabpanel it starts in, so focus tests must mount inside one. */
export function settingsPanelHost(): HTMLElement {
  const panel = document.createElement('section')
  panel.setAttribute('role', 'tabpanel')
  panel.tabIndex = 0
  document.body.append(panel)
  onTestFinished(() => panel.remove())
  return panel
}
