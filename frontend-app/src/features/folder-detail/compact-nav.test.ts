import '../../../../frontend/js/folder-hierarchy-nav.js'
import { afterEach, expect, it } from 'vitest'

const nav = window as Window & {
  prksFolderNavTriggerHtml?: (folder: unknown, rows: unknown) => string
  prksPaintFolderHierarchyNav?: (container: ParentNode, folder: unknown, rows: unknown) => void
}

afterEach(() => {
  document.body.innerHTML = ''
})

it('paints a Folder detail band from rows another reader loaded', () => {
  const folder = { id: 'F2', title: 'Marsh', parent: { id: 'F1', title: 'Field surveys' } }
  const container = document.createElement('div')
  container.innerHTML = `<div class="prks-folder-nav">${nav.prksFolderNavTriggerHtml!(folder, null)}</div>`
  document.body.append(container)
  const rows = [
    { id: 'F1', title: 'Field surveys', parent_id: null, child_count: 2 },
    { id: 'F2', title: 'Marsh', parent_id: 'F1', child_count: 0 },
    { id: 'F3', title: 'Dunes', parent_id: 'F1', child_count: 0 },
  ]
  expect(container.textContent).not.toContain('Dunes')
  nav.prksPaintFolderHierarchyNav!(container, { id: 'F9', title: 'Other' }, rows)
  expect(container.textContent).not.toContain('Dunes')
  nav.prksPaintFolderHierarchyNav!(container, folder, rows)
  expect(container.textContent).toContain('Dunes')
})
