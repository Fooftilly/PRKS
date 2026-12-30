/** The new file whose metadata editor opens with its page. */
let next = ''

export function editOnOpen(workId: string): void {
  next = workId
}

/** Opens the editor once, for the file `editOnOpen` named, when the server has it and its page still has the focus. */
export async function editIfAsked(workId: string): Promise<void> {
  if (!next || next !== workId) return
  next = ''
  if (!(await window.prksWaitForWorkOnServer?.(workId))) return
  const pane = window.prksGetFocusedTabContext?.() as { getEntity?: (kind: string) => { id?: string } | null } | null | undefined
  if (pane?.getEntity?.('work')?.id !== workId) return
  window.prksToggleRightPanelOverlay?.(true)
  await window.prksSetWorkDetailsMode?.('metadata')
}
