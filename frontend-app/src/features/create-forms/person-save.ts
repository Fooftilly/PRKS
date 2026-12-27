import { t } from '../../i18n'
import type { PersonPayload } from './submit'

export interface PersonSaveDeps {
  modal: () => HTMLElement | null
  isBusy: () => boolean
  setBusy: (busy: boolean) => void
  readPayload: () => PersonPayload | null
  createPerson: (payload: PersonPayload) => Promise<{ entity_id?: string } | null>
  /**
   * False keeps the draft open: the user chose not to create a same-name
   * Person, or `stillApplies` turned false before the question was asked.
   * `openExisting` ends this form and opens that Person instead.
   */
  confirmCreate?: (
    payload: PersonPayload,
    stillApplies: () => boolean,
    openExisting: (personId: string) => void,
  ) => Promise<boolean>
  alert: (message: string, title: string) => Promise<void>
  afterCreate: (created: { entity_id?: string } | null, stillOpening: () => boolean) => Promise<void>
}

/** The durable store's own message for a value it refused, or null. */
function storeRefusal(error: unknown): string | null {
  const refused = error as { prksLocalStoreCode?: unknown; message?: unknown } | null
  return refused?.prksLocalStoreCode === 'invalid_envelope' && typeof refused.message === 'string' && refused.message
    ? refused.message
    : null
}

/**
 * One in-flight create per modal opening.
 * Reopening clears the view busy flag for the new draft; an older completion
 * must not clear that busy state or close/navigate the newer opening.
 */
export function createPersonSaveGate() {
  let inFlight: { opening: string } | null = null

  async function save(deps: PersonSaveDeps): Promise<void> {
    const personModal = deps.modal()
    const opening = personModal ? personModal.dataset.prksOpenGeneration || '' : ''
    const matchesOpening = () =>
      !!personModal && personModal.dataset.prksOpenGeneration === opening
    const isLiveOpening = () => matchesOpening() && !personModal!.classList.contains('hidden')
    if (inFlight && inFlight.opening === opening) return
    if (deps.isBusy()) return
    const payload = deps.readPayload()
    if (!payload) return
    const saveToken = { opening }
    inFlight = saveToken
    deps.setBusy(true)
    try {
      if (deps.confirmCreate) {
        // The fields stay editable while the lookup runs: a changed draft
        // waits for a new Save instead of writing the one that was read.
        const captured = JSON.stringify(payload)
        const stillApplies = () => isLiveOpening() && JSON.stringify(deps.readPayload()) === captured
        const proceed = await deps.confirmCreate(payload, stillApplies, (personId) => {
          if (isLiveOpening()) void deps.afterCreate({ entity_id: personId }, matchesOpening)
        }).catch(() => true)
        if (!proceed || !stillApplies()) return
      }
      let created: { entity_id?: string } | null
      try {
        created = await deps.createPerson(payload)
      } catch (error) {
        if (!isLiveOpening()) return
        await deps.alert(storeRefusal(error) ?? t('createForms.person.saveFailed'), t('common.dialogTitle.couldNotSave'))
        return
      } finally {
        if (inFlight === saveToken) {
          inFlight = null
          if (isLiveOpening()) deps.setBusy(false)
        }
      }
      // Dismiss leaves the generation unchanged; require visibility so we do not
      // closeModals() into an unrelated open Group/Settings draft.
      if (!isLiveOpening()) return
      await deps.afterCreate(created, matchesOpening)
    } finally {
      if (inFlight === saveToken) {
        inFlight = null
        if (isLiveOpening()) deps.setBusy(false)
      }
    }
  }

  return { save }
}
