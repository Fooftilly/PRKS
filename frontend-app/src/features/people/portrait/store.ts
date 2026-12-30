import { deletePortrait, putPortrait, type StoredPortrait } from '../../../api/person-portrait'
import { PrksApiError, serverExplanation } from '../../../api/http'
import { t } from '../../../i18n'
import { pageLeaveGuard } from '../../../lifecycle/page-leave-guard'
import { queue, showMessage } from '../../undo/undo'
import type { PortraitChange } from './picture'

/**
 * Sends a portrait change and brings the copies this browser keeps up to date.
 * `base` is the `image_url` revision the user saw.
 */
export async function storePortrait(personId: string, change: PortraitChange, base: number): Promise<StoredPortrait> {
  const sent = await window.prksOfflineReadMark?.().catch(() => null)
  const person: StoredPortrait = change.kind === 'picture'
    ? await putPortrait(personId, change.file, base) : await deletePortrait(personId, base)
  await window.prksOfflineReconcilePersonPortrait?.(person, sent).catch(() => false)
  return person
}

/** The browser does not send the change; the message tells the reader why. */
export class PortraitNotSent extends Error {}

export function portraitFailure(error: unknown): string {
  if (error instanceof PortraitNotSent) return error.message
  if (error instanceof PrksApiError && error.status === 404) return t('people.portrait.notSent')
  if (error instanceof PrksApiError && error.status === 409) return t('people.save.changedElsewhere')
  return serverExplanation(error) || t('people.portrait.failed')
}

type Created = 'created' | 'refused' | 'gone'

interface SyncAnswer {
  acknowledged?: unknown
  refused?: { op_id?: unknown }
  op?: { op_id?: unknown }
  relayed?: SyncAnswer
}

/** Resolves when the server answered the queued `CREATE_PERSON` of `personId`. */
function whenCreated(personId: string): Promise<Created> {
  return new Promise((resolve) => {
    let looking = false
    const stop = window.prksSync?.subscribe?.((event) => {
      const heard = event as SyncAnswer | undefined
      const answer = heard?.relayed ?? heard
      const mine = answer?.op as { operation?: unknown; entity_id?: unknown } | undefined
      if (answer?.acknowledged && mine?.operation === 'CREATE_PERSON' && mine.entity_id === personId) finish('created')
      else void look()
    })
    function finish(result: Created): void {
      stop?.()
      resolve(result)
    }
    async function look(): Promise<void> {
      if (looking) return
      looking = true
      const waiting = (await queue()).find((op) => op.operation === 'CREATE_PERSON' && op.entity_id === personId)
      looking = false
      if (!waiting) finish('gone')
      else if (waiting.status === 'conflict') finish('refused')
      // Another tab heard the answer, and the row stays while a queued link needs it.
      else if (waiting.status === 'acknowledged') finish(waiting.server_result ? 'refused' : 'created')
    }
    void look()
  })
}

/**
 * Sends the portrait of a Person this page just created, once the server has
 * that Person. The picture is held by the page only, so leaving the page warns.
 */
export async function storePortraitOfNewPerson(personId: string, name: string, picture: File): Promise<void> {
  const key = `person-portrait:${personId}`
  let waiting = true
  pageLeaveGuard().hold(key, () => waiting)
  try {
    if (await whenCreated(personId) === 'refused') return
    await storePortrait(personId, { kind: 'picture', file: picture }, 0)
    void window.prksRepaintAfterUndo?.()
  } catch (error) {
    showMessage(t('people.portrait.newPersonFailed', { name, reason: portraitFailure(error) }))
  } finally {
    waiting = false
    pageLeaveGuard().release(key)
  }
}
