import { nextTick } from 'vue'

/** Opens Settings at the note templates. */
export async function openNoteTemplateSettings(): Promise<void> {
  window.openModal?.('settings-modal')
  document.querySelector<HTMLElement>('[data-prks-settings-category="reading"]')?.click()
  await nextTick()
  const heading = document.getElementById('prks-settings-note-templates')
  heading?.focus({ preventScroll: true })
  heading?.scrollIntoView({ block: 'start' })
}
