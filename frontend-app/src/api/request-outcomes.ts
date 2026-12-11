/**
 * The close of a keyed request whose answer was lost (#822).
 *
 * The first writer of the key's outcome wins: a request that committed first
 * makes the close answer `committed` with that request's answer; a close
 * that comes first makes the request refuse and commit nothing. After a
 * close the outcome is final.
 */
import { PrksApiError, prksApiRequest } from './http'

export type ClosedRequest = { outcome: 'committed'; response: unknown } | { outcome: 'closed' }

const CLOSE_ERROR = 'Could not confirm the earlier request.'

export async function closeRequestKey(key: string): Promise<ClosedRequest> {
  const payload = await prksApiRequest(`/api/request-outcomes/${encodeURIComponent(key)}/close`, { method: 'POST' })
  const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null
  if (record?.request_key === key && record.outcome === 'closed') return { outcome: 'closed' }
  if (record?.request_key === key && record.outcome === 'committed') return { outcome: 'committed', response: record.response }
  throw new PrksApiError(CLOSE_ERROR, 200, 'invalid_response')
}

/** A keyed request PRKS did not answer. Sent again with its key and input, it runs at most once. */
export interface KeyedAttempt<Input> {
  readonly key: string
  readonly input: Input
}

export type KeyedSend<Input, Answer> =
  | { status: 'done'; answer: Answer }
  | { status: 'refused'; error: unknown }
  /** The request may have committed. `refusal` is a resend's offline refusal, when that is why. */
  | { status: 'unconfirmed'; attempt: KeyedAttempt<Input>; refusal: unknown }

export interface KeyedSendDeps<Input, Answer> {
  send: (input: Input, key: string) => Promise<Answer>
  /** The answer of the request the key names, or null when it never commits. */
  close: (key: string) => Promise<Answer | null>
  newKey: () => string
}

function offlineRefusal(err: unknown): boolean {
  return (err as { prksOfflineRefused?: unknown } | null)?.prksOfflineRefused === true
}

/**
 * A keyed request, or the resend of one PRKS did not answer. Only a refusal
 * from PRKS, or a request never sent, proves a request commits nothing. A
 * refused resend does not prove that of the first request: closing its key
 * decides.
 */
export async function sendKeyedOnce<Input, Answer>(
  held: KeyedAttempt<Input> | null,
  input: Input,
  deps: KeyedSendDeps<Input, Answer>,
): Promise<KeyedSend<Input, Answer>> {
  const attempt = held ?? { key: deps.newKey(), input }
  const pending = (refusal: unknown = null): KeyedSend<Input, Answer> => ({ status: 'unconfirmed', attempt, refusal })
  try {
    return { status: 'done', answer: await deps.send(attempt.input, attempt.key) }
  } catch (err) {
    const refused = err instanceof PrksApiError && !err.local && err.status >= 400 && err.status < 500
    if (!refused && !offlineRefusal(err)) return pending()
    if (!held) return { status: 'refused', error: err }
    if (!refused) return pending(err)
    let made: Answer | null
    try {
      made = await deps.close(attempt.key)
    } catch {
      return pending()
    }
    return made !== null ? { status: 'done', answer: made } : { status: 'refused', error: err }
  }
}
